import { Prisma, type OrganizationCharge, type OrganizationChargeKind, type OrganizationChargeRefund } from "@prisma/client";
import type Stripe from "stripe";
import prisma from "../lib/prisma";
import OrganizationChargeRepo from "../repositories/organization-charge.repository";
import OrganizationBillingRepo, { payerOf } from "../repositories/organization-billing.repository";
import OrganizationRepo from "../repositories/organization.repository";
import ClientRequestRepo from "../repositories/client-request.repository";
import { organizationCardProviderNamed, type CardChargeResult } from "../payments/organization-card-provider";
import { tenantFor, type StripeTenant } from "../payments/forhu-payment";
import EngagementStartSvc from "./engagement-start.service";
import CaseSeedSvc from "./case-seed.service";
import EngagementAiBudgetSvc, { meteredCaseIdOf } from "./engagement-ai-budget.service";
import NotificationSvc from "./notification.service";
import { emitToUser } from "../lib/socket";
import logger from "../utils/logger";
import HttpError from "../utils/http-error";
import LawyerPricingSvc from "./lawyer-pricing.service";
import type { TenantCode } from "../types/tenant-code";
import { CLIENT_HANDOFF_SOCKET_EVENTS, type ClientRequestUpdatedEvent, type EngagementAiBudgetEvent } from "../types/client-handoff";

const NO_CARD = "There's no card on file. An owner or admin can add one in the organization's billing settings.";
/** A solo lawyer pays with their own card (docs/adr/0022). */
const NO_OWN_CARD = "There's no card on file. Add one in your profile's billing settings.";
const UNREACHABLE = "We couldn't reach the payment provider. Try again in a moment.";

export type ChargeOutcome = "SUCCEEDED" | "PENDING" | "FAILED";

type SettledCharge = Pick<OrganizationCharge, "id" | "kind" | "requestId" | "organizationId" | "lawyerId" | "failureReason">;

/** Charge in the contract: one of a firm's charges, with what's been refunded of it (#520). Shared by
 * the firm's fee history and the admin app. */
export function chargeDto(c: OrganizationCharge & { refunds: OrganizationChargeRefund[] }, lawyerName: string | null) {
  const refunded = c.refunds.filter((r) => r.status === "SUCCEEDED").reduce((sum, r) => sum + r.amountMinor, 0);
  return {
    id: c.id,
    kind: c.kind,
    status: c.status,
    amount: { amountMinor: c.amountMinor, currency: c.currency },
    /** An AI top-up's credit to the engagement's AI budget (#516); null on a per-case fee. */
    credit: c.creditMinor === null ? null : { amountMinor: c.creditMinor, currency: c.currency },
    refunded: { amountMinor: refunded, currency: c.currency },
    requestId: c.requestId,
    lawyer: c.lawyerId ? { id: c.lawyerId, name: lawyerName ?? "" } : null,
    failureReason: c.failureReason,
    /** Stripe's receipt for a paid charge; null for a test card or before it's paid. */
    receiptUrl: c.receiptUrl,
    provider: c.provider,
    createdAt: c.createdAt,
  };
}

/**
 * Charges to a law firm's card on file (OrganizationCharge). The per-case fee (#513) is charged when
 * a client confirms the firm's lawyer: once it goes through, the request is ENGAGED. A declined card
 * leaves the request CONFIRMED, and the lawyer retries once the card is updated. Each attempt goes
 * through the provider the card was saved with (organizationCardProviderNamed), so a test card is
 * never charged for real. AI top-ups (#516) charge the same way, to the same card, and add their
 * credit to the engagement's AI budget once paid.
 */
export default class OrganizationChargeSvc {
  /** What confirming a lawyer charges their organization: the tenant's introduction fee, set in
   * admin (LawyerPricingSvc, #598). */
  static async perCaseFee(tenantId: string) {
    return (await LawyerPricingSvc.forTenant(tenantId)).introFee;
  }

  /** 402 CARD_REQUIRED unless the payer has a card on file: the firm (`organizationId`), or for a
   * solo lawyer their own. Before anything that will be charged to it: sending a quote (#933) and
   * buying a top-up (#516). */
  static async assertCardOnFile(organizationId: string | null, lawyerId: string): Promise<void> {
    const billing = await OrganizationBillingRepo.find(payerOf(organizationId, lawyerId)!);
    if (!billing?.paymentMethodId) throw new HttpError(organizationId ? NO_CARD : NO_OWN_CARD, 402, "CARD_REQUIRED");
  }

  /** The AI top-up packs on offer to the tenant's lawyers (TopUpPack in the contract), set in admin
   * (LawyerPricingSvc, #598). */
  static async topUpPacks(tenantId: string) {
    return (await LawyerPricingSvc.forTenant(tenantId)).topUpPacks;
  }

  /**
   * Buys an AI top-up pack for an engaged request (#516), after the lawyer has approved it: never
   * automatic. Charged to the same payer as the per-case fee (the firm, or a solo lawyer's own
   * card), at once. The credit counts once the payment goes through, from Stripe's direct answer or
   * its webhook (applyStripeIntent). Returns the charge after that attempt: SUCCEEDED, or PENDING
   * while the bank decides. 402 CARD_REQUIRED with no card on file (nothing is recorded), 402
   * CHARGE_FAILED when declined (the failed charge stays in the fee history), 409 while the
   * request isn't engaged or another top-up is still being charged.
   */
  static async buyTopUp(input: { tenantCode: TenantCode; requestId: string; organizationId: string | null; lawyerId: string; packId: string }): Promise<OrganizationCharge> {
    const pack = (await LawyerPricingSvc.forTenantCode(input.tenantCode)).topUpPacks.find((p) => p.id === input.packId);
    if (!pack) throw new HttpError("There's no top-up pack with that id.", 400);
    await OrganizationChargeSvc.assertCardOnFile(input.organizationId, input.lawyerId);

    const charge = await OrganizationChargeRepo.createTopUp({
      requestId: input.requestId,
      organizationId: input.organizationId,
      lawyerId: input.lawyerId,
      amountMinor: pack.price.amountMinor,
      creditMinor: pack.credit.amountMinor,
      currency: pack.price.currency,
    });
    if (charge === null) throw new HttpError("This request isn't engaged.", 409, "INVALID_REQUEST_STATUS");
    if (charge === "BUSY") throw new HttpError("A top-up is already being charged. Wait for it to finish.", 409, "INVALID_REQUEST_STATUS", { chargeStatus: "PENDING" });

    const outcome = await OrganizationChargeSvc.attempt(charge.id);
    const after = (await OrganizationChargeRepo.findById(charge.id))!;
    if (outcome === "FAILED") throw new HttpError(after.failureReason ?? "The card was declined.", 402, "CHARGE_FAILED");
    return after;
  }

  /**
   * One attempt at a charge, then whatever follows from it (engaging the request, or telling the firm
   * the card was declined). Returns how it ended; null when another attempt is already running or it
   * had already gone through.
   */
  static async attempt(chargeId: string): Promise<ChargeOutcome | null> {
    const charge = await OrganizationChargeRepo.findById(chargeId);
    if (!charge) return null;
    // The firm's card, or for a solo lawyer (no organization) their own.
    const payer = payerOf(charge.organizationId, charge.lawyerId);
    const billing = payer ? await OrganizationBillingRepo.find(payer) : null;
    if (!billing?.paymentMethodId) {
      const reason = charge.organizationId ? NO_CARD : NO_OWN_CARD;
      await OrganizationChargeRepo.failWithoutAttempt(chargeId, reason);
      await OrganizationChargeSvc.after({ ...charge, failureReason: reason }, "FAILED", false);
      return "FAILED";
    }

    const provider = organizationCardProviderNamed(billing.provider);
    // The card's own Stripe account (where the payer's customer is); the charge is made, read and
    // refunded there.
    const stripeTenant = tenantFor(null, billing.stripeTenant);
    const attempt = await OrganizationChargeRepo.startAttempt(chargeId, provider.name, stripeTenant);
    if (attempt === null) return null;

    let result: CardChargeResult;
    try {
      result = await provider.charge({
        chargeId,
        attempt,
        customerId: billing.customerId,
        paymentMethodId: billing.paymentMethodId,
        stripeTenant,
        amountMinor: charge.amountMinor,
        currency: charge.currency,
        description: charge.kind === "PER_CASE_FEE" ? "ilovelawyer introduction fee for a client request" : "ilovelawyer AI top-up",
        metadata: {
          ...(charge.organizationId ? { organizationId: charge.organizationId } : charge.lawyerId ? { lawyerId: charge.lawyerId } : {}),
          ...(charge.requestId ? { requestId: charge.requestId } : {}),
        },
      });
    } catch (err) {
      logger.error("Organization charge: provider unreachable", { chargeId, attempt, err: err instanceof Error ? err.message : String(err) });
      await OrganizationChargeRepo.abandonAttempt(chargeId, attempt, UNREACHABLE);
      await OrganizationChargeSvc.after({ ...charge, failureReason: UNREACHABLE }, "FAILED", false);
      return "FAILED";
    }

    if (result.status === "PENDING") {
      await OrganizationChargeRepo.setPaymentIntent(chargeId, attempt, result.paymentIntentId);
      return "PENDING";
    }
    const { settled, engaged } = await OrganizationChargeRepo.settle(chargeId, { attempts: attempt, status: "PENDING" }, result);
    if (settled) await OrganizationChargeSvc.after({ ...charge, failureReason: result.failureReason }, result.status, engaged);
    return result.status;
  }

  /**
   * Stripe's payment_intent.succeeded / payment_intent.payment_failed for one of our charges (a bank
   * that settled later, or a payment whose direct answer never arrived). The payment is read fresh
   * from Stripe rather than trusted from the event.
   */
  static async applyStripeIntent(intent: Stripe.PaymentIntent) {
    const chargeId = intent.metadata?.chargeId;
    const charge = (chargeId ? await OrganizationChargeRepo.findById(chargeId) : null) ?? (await OrganizationChargeRepo.findByPaymentIntent(intent.id));
    if (!charge || charge.provider !== "STRIPE") {
      logger.info("Stripe webhook: no organization charge of ours", { paymentIntentId: intent.id });
      return;
    }
    const result = await OrganizationChargeSvc.readStripe(intent.id, tenantFor(null, charge.stripeTenant));
    if (!result || result.status === "PENDING") return;
    // A success is recorded whatever we'd marked; a failure only ends the attempt that made this payment.
    const when = result.status === "SUCCEEDED" ? { status: { in: ["PENDING" as const, "FAILED" as const] } } : { status: "PENDING" as const, paymentIntentId: intent.id };
    const { settled, engaged } = await OrganizationChargeRepo.settle(charge.id, when, result);
    if (settled) await OrganizationChargeSvc.after({ ...charge, failureReason: result.failureReason }, result.status, engaged);
  }

  /** The organization's fee history (Charge in the contract), newest first. */
  static async listForOrganization(organizationId: string, query: { kind?: OrganizationChargeKind; page: number; limit: number }) {
    const { total, data } = await OrganizationChargeRepo.listForOrganization(organizationId, query.kind, query.page, query.limit);
    const lawyerIds = [...new Set(data.map((c) => c.lawyerId).filter((id): id is string => !!id))];
    const names = new Map((await OrganizationChargeRepo.findUserNames(lawyerIds)).map((u) => [u.id, u.name || u.email] as const));
    return { total, data: data.map((c) => chargeDto(c, c.lawyerId ? (names.get(c.lawyerId) ?? null) : null)) };
  }

  /** A solo lawyer's own fee history (charges with no organization), newest first. */
  static async listForLawyer(lawyerId: string, query: { kind?: OrganizationChargeKind; page: number; limit: number }) {
    const { total, data } = await OrganizationChargeRepo.listForLawyer(lawyerId, query.kind, query.page, query.limit);
    const names = new Map((await OrganizationChargeRepo.findUserNames([lawyerId])).map((u) => [u.id, u.name || u.email] as const));
    return { total, data: data.map((c) => chargeDto(c, names.get(lawyerId) ?? null)) };
  }

  private static async readStripe(paymentIntentId: string, tenant: StripeTenant): Promise<CardChargeResult | null> {
    const stripe = organizationCardProviderNamed("STRIPE");
    if (stripe.mode !== "hosted") return null;
    return stripe.chargeStatus(paymentIntentId, tenant);
  }

  /** What follows a settled charge. For a per-case fee: engaged, both sides are told; declined, the
   * lawyer and the organization's owners and admins are told to update the card. For a top-up, see
   * afterTopUp. */
  private static async after(charge: SettledCharge, outcome: ChargeOutcome, engaged: boolean) {
    if (charge.kind === "AI_TOP_UP") return OrganizationChargeSvc.afterTopUp(charge, outcome);
    if (charge.kind !== "PER_CASE_FEE" || !charge.requestId || outcome === "PENDING") return;
    const request = await ClientRequestRepo.findForLawyer(charge.requestId);
    if (!request) return;
    const now = new Date().toISOString();

    if (outcome === "SUCCEEDED") {
      if (!engaged) return;
      await OrganizationRepo.writeAudit({ caseId: request.caseId, action: "client_request.engaged", payload: { requestId: request.id, chargeId: charge.id } });
      const updated: ClientRequestUpdatedEvent = { requestId: request.id, status: "ENGAGED", updatedAt: now };
      emitToUser(request.clientId, "client-request:updated", updated);
      if (charge.lawyerId) {
        const claimRow = request.claims.find((c) => c.lawyerId === charge.lawyerId && c.outcome === "ENGAGED");
        if (claimRow && request.disclosure) await EngagementStartSvc.seedLawyerCase(request.id, request.caseId, claimRow.id, charge.lawyerId, charge.organizationId, request.disclosure);
        else if (claimRow) await OrganizationChargeSvc.seedLawyerCase(request.id, request.caseId, claimRow.id, charge.lawyerId, charge.organizationId);
        emitToUser(charge.lawyerId, "client-request:updated", updated);
        await OrganizationChargeSvc.notify(charge.lawyerId, {
          title: "You're engaged on a client request",
          message: "The client confirmed you and the introduction fee went through.",
          link: `/homepage/client-requests/${request.id}`,
        });
      }
      return;
    }

    await OrganizationRepo.writeAudit({ caseId: request.caseId, action: "client_request.charge_failed", payload: { requestId: request.id, chargeId: charge.id } });
    const updated: ClientRequestUpdatedEvent = { requestId: request.id, status: "CONFIRMED", updatedAt: now };
    // A solo lawyer's charge has no organization: only they are told.
    const admins = charge.organizationId ? await OrganizationChargeRepo.findBillingAdmins(charge.organizationId) : [];
    const told = new Set([...(charge.lawyerId ? [charge.lawyerId] : []), ...admins]);
    for (const userId of told) {
      emitToUser(userId, "client-request:updated", updated);
      // Only the engaged lawyer can open the request and retry (#1046); an admin fixes the firm's card.
      const engaged = userId === charge.lawyerId;
      await OrganizationChargeSvc.notify(userId, {
        organizationId: charge.organizationId ?? undefined,
        title: "The introduction fee couldn't be charged",
        message: engaged
          ? `${charge.failureReason ?? "The card was declined."} The client is waiting: update the card, then retry from the request.`
          : `${charge.failureReason ?? "The card was declined."} The client is waiting: update the firm's card, then the lawyer can retry from the request.`,
        link: engaged ? `/homepage/client-requests/${request.id}` : "/homepage/organization",
      });
    }
  }

  /**
   * Seeds the lawyer their own Case from the client's (CaseSeedSvc.seed, Task 10 — the marketplace
   * path's equivalent of `CaseLawyerInviteSvc.redeem`'s seed-then-lock pattern), and records it on
   * the claim. `OrganizationChargeRepo.settle` already committed this *request* ENGAGED in its own
   * transaction before `after` is ever called — that can't be undone from here, the card was
   * already charged. So the Case-row lock below isn't guarding this request's own transition (it's already
   * happened); it's here so this and a same-case invite redemption (`CaseLawyerInviteSvc.redeem`,
   * which takes the identical lock) are serialized against each other, and only one of them ends up
   * with a seeded Case. The recheck excludes this request at the DB level (`excludeRequestId`), so
   * finding anything means a *different* request is already ENGAGED on the case: seeding is skipped
   * (the now-pointless seeded Case is discarded, CaseSeedSvc.discard), it's logged at error level,
   * and the claim's `lawyerCaseId` stays null.
   *
   * KNOWN LIMITATION: on the marketplace-payment path specifically, OrganizationChargeRepo.settle
   * commits this request ENGAGED (driven by the card charge's answer or Stripe's webhook) strictly
   * before this lock ever runs — so two ENGAGED requests on one case, each with its own payment
   * already captured, CAN happen here. Nothing refunds automatically. Not fixed because ilovelawyer
   * is moving away from handling marketplace lawyer-payment transactions (future revenue: lawyer
   * subscription fee + client top-up credits). Tracked in the follow-up ticket (not yet filed)
   * alongside the ilovelawyer-app engagement-view gap. CaseLawyerInviteSvc's own checks now refuse
   * an invite (and its redemption) while any marketplace request is open on the case, so reaching
   * this needs a genuine concurrent race, not ordinary sequential use.
   *
   * A failed `seed()` itself (an S3 outage, say) is caught rather than left to propagate: this runs
   * in the middle of `after`'s post-charge steps, and a thrown error here must not stop
   * the notifications/socket emits that come after it — same "skip, don't block" outcome as a
   * lock-loss.
   */
  private static async seedLawyerCase(requestId: string, caseId: string, claimId: string, lawyerId: string, organizationId: string | null): Promise<void> {
    let seeded: { caseId: string };
    try {
      seeded = await CaseSeedSvc.seed({ sourceCaseId: caseId, lawyerId, organizationId });
    } catch (err) {
      logger.error("Organization charge: seeding the lawyer's own case failed; the claim's lawyerCaseId stays unset", { err, caseId, requestId });
      return;
    }
    const ok = await prisma.$transaction(async (tx) => {
      // Correctness depends on Postgres's default READ COMMITTED isolation (the recheck below sees
      // whatever a lock holder committed before releasing it); under REPEATABLE READ/SERIALIZABLE it
      // would read an older snapshot and could miss a same-case invite redemption's commit.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "Case" WHERE id = ${caseId} FOR UPDATE`);
      // Excludes this request itself: findEngagedLawyerForCase is a plain findFirst, so without this
      // exclusion a genuine conflict (two ENGAGED requests on the case) could be missed whenever
      // Postgres happens to return this request's own row first.
      const engaged = await ClientRequestRepo.findEngagedLawyerForCase(caseId, tx, requestId);
      if (engaged) return false;
      await tx.clientRequestClaim.update({ where: { id: claimId }, data: { lawyerCaseId: seeded.caseId } });
      return true;
    });
    if (!ok) {
      logger.error("Organization charge: case already has a different engaged lawyer; discarding the lawyer's seeded case", { caseId, requestId, seededCaseId: seeded.caseId });
      await CaseSeedSvc.discard(seeded.caseId);
    }
  }

  /** A top-up that went through: the lawyer's AI meter is sent the new budget (engagement:ai-budget),
   * so blocked AI work can carry on. One that was declined, perhaps later by the bank: the lawyer is
   * told no credit was added. Nobody else is waiting on it. */
  private static async afterTopUp(charge: SettledCharge, outcome: ChargeOutcome) {
    if (!charge.requestId || !charge.lawyerId || outcome === "PENDING") return;
    if (outcome === "SUCCEEDED") {
      const request = await ClientRequestRepo.findForLawyer(charge.requestId);
      const budget = await EngagementAiBudgetSvc.forRequest(charge.requestId, request ? meteredCaseIdOf(request) : null);
      const event: EngagementAiBudgetEvent = { requestId: charge.requestId, percentUsed: budget.percentUsed, state: budget.state };
      emitToUser(charge.lawyerId, CLIENT_HANDOFF_SOCKET_EVENTS.ENGAGEMENT_AI_BUDGET, event);
      return;
    }
    await OrganizationChargeSvc.notify(charge.lawyerId, {
      organizationId: charge.organizationId ?? undefined,
      title: "Your AI top-up couldn't be charged",
      message: `${charge.failureReason ?? "The card was declined."} No AI credit was added.`,
      link: `/homepage/client-requests/${charge.requestId}`,
    });
  }

  private static async notify(userId: string, n: { organizationId?: string; title: string; message: string; link: string }) {
    await NotificationSvc.create({ userId, type: "CLIENT_REQUEST", ...n }).catch((err) =>
      logger.error("Organization charge: failed to create notification", { err, userId }),
    );
  }
}
