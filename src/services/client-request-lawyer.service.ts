import { assertCaseFilingReviewed, caseFilingReviews } from "./client-filing-audit.service";
import { approvalPermissions, isKrConsultationVersion, krSharingVersion } from "../markets/kr/consultation";
import logger from "../utils/logger";
import KrApprovalEmail from "../markets/kr/approval-alert";
import { readDisclosure } from "./consultation-disclosure.service";
import { handoffPackageDocuments } from "../markets/kr/approved-handoff";
import { scopedState } from "../markets/kr/scoped-consent";
import { KR_SCOPED_CONSENT } from "../markets/kr/consultation";
import approveKrConsultation from "../markets/kr/approve-consultation";
import type { ClientRequestStatus, LawyerExit, PassReason, Quotation, QuoteType, ReleaseReason } from "@prisma/client";
import ClientRequestRepo from "../repositories/client-request.repository";
import ClientRequestClaimRepo from "../repositories/client-request-claim.repository";
import LawyerProfileRepo, { type LawyerProfileRow } from "../repositories/lawyer-profile.repository";
import OrganizationRepo from "../repositories/organization.repository";
import ClientRequestMatchingSvc, { onlyLawyerOf } from "./client-request-matching.service";
import ClientRequestNotifySvc from "./client-request-notify.service";
import CaseAreaSvc from "./case-area.service";
import ClientRequestBriefSvc from "./client-request-brief.service";
import OrganizationChargeSvc, { chargeDto } from "./organization-charge.service";
import LawyerPricingSvc, { type Money } from "./lawyer-pricing.service";
import OrganizationChargeRepo from "../repositories/organization-charge.repository";
import QuotationRepo, { type QuotationDraft, type QuotationRefusal } from "../repositories/quotation.repository";
import QuotationPaymentRepo from "../repositories/quotation-payment.repository";
import PayoutSettingsSvc from "./payout-settings.service";
import LawyerExitSvc, { initialLawyerExitStatus } from "./lawyer-exit.service";
import EngagementCompletionSvc, { completionDto } from "./engagement-completion.service";
import LawyerExitRepo from "../repositories/lawyer-exit.repository";
import WalletSvc from "./wallet.service";
import WalletRepo from "../repositories/wallet.repository";
import { quotationDto } from "./quotation.dto";
import { QUOTATION_DEFAULT_VALIDITY_DAYS, QUOTATION_MAX_VALIDITY_DAYS } from "../constants/payout.constants";
import EngagementAccessSvc from "./engagement-access.service";
import EngagementStartSvc from "./engagement-start.service";
import EngagementAiBudgetSvc, { meteredCaseIdOf } from "./engagement-ai-budget.service";
import SecurityAuditSvc from "./security-audit.service";
import AccountLimitsSvc from "./account-limits.service";
import { emitToUser } from "../lib/socket";
import NotificationSvc from "./notification.service";
import HttpError from "../utils/http-error";
import type { TenantCode } from "../types/tenant-code";
import type { ClientRequestTakenEvent, ClientRequestUpdatedEvent, CloseOutcome, LawyerExitForLawyer, QuotationInvoice, QuoteTerms } from "../types/client-handoff";
import { CLIENT_REQUEST_MAX_LAWYERS, paysLawyerDirectly, requestWorkflow, quoteMaxMinorOf } from "../constants/client-request.constants";
import { CLIENT_REQUESTS_OPEN_TENANTS, requestCurrencyOf } from "../constants/client-sites.constants";
import ChatRepo from "../repositories/chat.repository";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import { openDocumentNote } from "../repositories/document-note.repository";
import { answeredQuestion } from "./evidence-question.service";
import { openClientSummary } from "../utils/client-summary";
import { evidenceStateOf } from "../utils/client-evidence-plan";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import { documentFileUrl } from "./document.service";
import type { CaseIntake, IntakePackageCaseDetails, IntakePackageDocument, IntakePackageEvidence, IntakePackageForLawyer, IntakePackageMessage } from "../types/client-intake";
import { moneyText } from "../utils/money-text";

/** What a case with no intake run yet looks like in the package — never undefined, so the lawyer
 * app always has something to render rather than a special-casing null. */
const EMPTY_INTAKE: CaseIntake = {
  generatedAt: null,
  status: "EMPTY",
  updates: { allowed: true, leftToday: 0 },
  summary: null,
  people: [],
  timeline: [],
  facts: [],
  goals: [],
  concerns: [],
  questionsForLawyer: [],
  deadlines: [],
  missing: [],
  conflicts: [],
  storySoFar: [],
  completeness: null,
  formFields: {
    parties: [],
    witnesses: [],
    typeOfAction: [],
    venue: null,
    timeline: [],
    clientGoals: [],
    relationship: [],
    roleAndTerms: [],
    reasonGiven: [],
    missing: ["parties", "witnesses", "typeOfAction", "venue", "timeline", "clientGoals", "relationship", "roleAndTerms", "reasonGiven"],
  },
};

/** Who's asking, from the lawyer app's resolved workspace (X-Organization-Id): their firm, or null
 * for a solo lawyer, who has no organization and is charged on their own card (docs/adr/0022). */
export interface LawyerContext {
  userId: string;
  organizationId: string | null;
  tenantCode: TenantCode;
}

/** A quotation as the lawyer app sends it. `amount` is the lawyer's service fee; `expiresAt` an ISO date. */
export interface QuotationInput {
  type: QuoteType;
  amount: { amountMinor: number; currency: string };
  message: string;
  expiresAt: string | Date;
}

type LawyerRequest = NonNullable<Awaited<ReturnType<typeof ClientRequestRepo.findForLawyer>>>;

const NOT_FOUND = () => new HttpError("Request not found", 404);
const DAY_MS = 24 * 60 * 60 * 1000;

/** The lawyer's quotation on their claim: their draft, or the one they sent, with the platform fee
 * and total the client sees, and its expiry. */
function quotationOf(claim: LawyerRequest["claims"][number] | undefined) {
  return claim?.quotation ? quotationDto(claim.quotation) : null;
}

/** The lawyer's quote on a claim (#512), or null before they've sent one. Kept for older apps;
 * `quotation` is the whole of it. */
function quoteOf(claim: LawyerRequest["claims"][number] | undefined) {
  if (!claim?.quotedAt) return null;
  return {
    type: claim.quoteType,
    amount: { amountMinor: claim.quoteAmountMinor, currency: claim.quoteCurrency },
    message: claim.quoteMessage,
    sentAt: claim.quotedAt,
  };
}

/** The lawyers on a request now: its open claims. */
function openClaims(r: LawyerRequest) {
  return r.claims.filter((c) => c.outcome === null);
}

/**
 * The request's status as one lawyer sees it. Several lawyers (phase 5): the request stays ROUTED
 * until the client picks a quote, so a lawyer on it sees where their own claim is: CLAIMED once
 * they've joined, QUOTED once they've sent a quote, as when one lawyer held a request.
 */
function statusFor(r: LawyerRequest, mine: LawyerRequest["claims"][number] | undefined): ClientRequestStatus {
  if (r.status === "ROUTED" && mine?.outcome === null) return mine.quotedAt ? "QUOTED" : "CLAIMED";
  return r.status;
}

/** ClientRequestForLawyer in the contract, as `lawyerId` sees it. The engagement is filled by #514;
 * until then it's always empty. The per-case fee's charge shows only to the lawyer it's for, and only
 * on a request accepted before quotation payments. `quoteTerms` is how the platform fee on a quote is
 * worked out now (QuoteTerms), for the app's preview. */
/** What the engagement's money looks like to the lawyer: whether the client paid through ilovelawyer
 * (so closing needs an outcome), and their Lawyer Exit, if they made one. */
interface EngagementMoney {
  paid: boolean;
  exit: LawyerExitForLawyer | null;
}

function exitForLawyer(e: LawyerExit): LawyerExitForLawyer {
  const money = (amountMinor: number) => ({ amountMinor, currency: e.currency as "GBP" });
  return {
    status: e.status,
    reason: e.reason,
    workDone: e.workDone,
    claimed: e.claimedMinor === null ? null : money(e.claimedMinor),
    refunded: money(e.refundedMinor),
    createdAt: e.createdAt.toISOString(),
    settledAt: e.settledAt?.toISOString() ?? null,
  };
}

/** EngagementMoney for the lawyer's engaged claim, or null when they aren't the one engaged. */
async function engagementMoneyOf(r: LawyerRequest, lawyerId: string): Promise<EngagementMoney | null> {
  const mine = r.claims.find((c) => c.lawyerId === lawyerId && c.outcome === "ENGAGED");
  if (!mine) return null;
  const [payment, exit] = await Promise.all([mine.quotation ? QuotationPaymentRepo.findPaid(mine.quotation.id) : null, LawyerExitRepo.findByRequest(r.id)]);
  return { paid: !!payment, exit: exit && exit.lawyerId === lawyerId ? exitForLawyer(exit) : null };
}

/** `money` (the engagement's payment and Lawyer Exit) is filled in on one request (GET, close), not
 * on lists. */
function assertScopedWorkspace(request: LawyerRequest, lawyer: LawyerContext) {
  if (request.consentVersion !== KR_SCOPED_CONSENT) return;
  const claim = request.claims.find(c => c.lawyerId === lawyer.userId && (c.outcome === null || c.outcome === "ENGAGED"));
  if (lawyer.tenantCode !== "KR" || request.requestedLawyerId !== lawyer.userId || (claim && claim.organizationId !== lawyer.organizationId)) throw NOT_FOUND();
}

async function toDto(r: LawyerRequest, lawyerId: string, terms: LawyerTerms, brief: unknown = r.brief, money: EngagementMoney | null = null) {
  if (brief && (await caseFilingReviews([r.caseId])).get(r.caseId)?.quarantine) brief = null;
  const mine = r.claims.find((c) => c.lawyerId === lawyerId);
  return {
    id: r.id,
    approvalConsented: approvalPermissions.every(({ purpose }) => r.sharingConsents?.some((receipt) => receipt.lawyerId === lawyerId && receipt.version === krSharingVersion(!!r.disclosure) && receipt.purpose === purpose)),
    ...(await scopedState(r,false)),
    workflow: requestWorkflow(r.client.tenant?.code, r),
    status: statusFor(r, mine),
    brief,
    routedAt: r.routedAt,
    routingExpiresAt: r.status === "ROUTED" ? r.routingExpiresAt : null,
    // Several lawyers: how many are on it now, of maxLawyersOf.
    lawyersOn: openClaims(r).length,
    maxLawyers: maxLawyersOf(r),
    // The client asked for this lawyer by name, from the marketplace.
    askedForYou: r.requestedLawyerId === lawyerId,
    // Only they are offered it until routingExpiresAt; after that it goes to every matching lawyer.
    onlyForYou: r.requestedOnly && r.requestedLawyerId === lawyerId,
    claim: mine
      ? {
          byMe: true,
          lawyer: { id: mine.lawyer.id, name: mine.lawyer.name ?? "" },
          claimedAt: mine.claimedAt,
          claimExpiresAt: mine.expiresAt,
          // NOT_CHOSEN: the client hired another lawyer, or didn't pick anyone in time.
          outcome: mine.outcome,
        }
      : null,
    quote: quoteOf(mine),
    quotation: quotationOf(mine),
    quoteTerms: terms.quoteTerms,
    perCaseFee: terms.perCaseFee,
    // The client pays this lawyer directly (KR): no payment, earning or fee through ilovelawyer.
    paysLawyerDirectly: !money?.paid && terms.paysLawyerDirectly,
    charge: chargeOf(r, lawyerId),
    engagement:
      mine?.outcome === "ENGAGED"
        ? {
            // The client's own case. Since auto-seeding replaced CaseAccess grants the lawyer can
            // no longer open it; kept because it's still the engagement's identity (the case the
            // request is on) and older lawyer apps read it. Open `lawyerCaseId` instead.
            caseId: r.caseId,
            // The lawyer's own Case for this engagement, seeded from the client's when they were
            // engaged (invite redemption or a marketplace engagement): the one they can open and
            // work in. A snapshot as of that moment, not a live view of the client's case. Null
            // only if seeding failed (logged for ops) or on an engagement from before seeding.
            lawyerCaseId: mine.lawyerCaseId,
            lawyerCaseOrganizationId: mine.organizationId,
            // The client's workspace the case lives in, as for any case shared to view
            // (CaseShareRepo's workspaceId: the case's organization, else the owner's own). Only
            // meaningful for a legacy engagement that still holds CaseAccess.
            workspaceId: r.case.organizationId ?? `user:${r.client.id}`,
            clientName: r.disclosure ? "" : r.client.name || r.client.username,
            engagedAt: r.engagedAt!,
            closedAt: r.closedAt,
            closedBy: r.closedBy,
            // A workspace copy made through the retired "copy to my workspace", on an engagement
            // from before seeding; null on every newer one.
            copyCaseId: r.copyCaseId,
            // The lawyer's "the work is finished", waiting on the client or answered.
            completion: completionDto(r),
            ...(money ? { paid: money.paid, exit: money.exit } : {}),
          }
        : null,
  };
}

interface LawyerTerms {
  /** The tenant's introduction fee: only charged on requests accepted before quotation payments. */
  perCaseFee: Money;
  quoteTerms: QuoteTerms;
  paysLawyerDirectly: boolean;
}

/** The lawyer's tenant's terms, set in admin: the old introduction fee (#598) and how the platform
 * fee on a quote is worked out (PayoutSettingsSvc). Where the client pays the lawyer directly (KR)
 * neither applies: the introduction fee reads 0 and quoteTerms has no fee. */
async function feeOf(lawyer: LawyerContext): Promise<LawyerTerms> {
  const [pricing, quoteTerms] = await Promise.all([LawyerPricingSvc.forTenantCode(lawyer.tenantCode), PayoutSettingsSvc.quoteTerms(lawyer.tenantCode)]);
  const direct = paysLawyerDirectly(lawyer.tenantCode);
  return { perCaseFee: direct ? { ...pricing.introFee, amountMinor: 0 } : pricing.introFee, quoteTerms, paysLawyerDirectly: direct };
}

function chargeOf(r: LawyerRequest, lawyerId: string) {
  const fee = r.charges.find((c) => c.lawyerId === lawyerId);
  if (!fee) return null;
  return { id: fee.id, status: fee.status, amount: { amountMinor: fee.amountMinor, currency: fee.currency }, failureReason: fee.failureReason };
}

/** A request's site: its client's (UK for a client from before sites). */
function siteOf(r: { client?: { tenant?: { code: string } | null } | null }): string {
  return r.client?.tenant?.code ?? "UK";
}

function criteriaOf(r: LawyerRequest) {
  return { country: siteOf(r), caseAreas: r.case.caseAreas, ukJurisdiction: r.case.ukJurisdiction, onlyLawyerId: onlyLawyerOf(r) };
}

/** How many lawyers can be on the request at once: one while it's limited to the lawyer the client
 * named, else CLIENT_REQUEST_MAX_LAWYERS. */
function maxLawyersOf(r: LawyerRequest) {
  return r.requestedOnly ? 1 : CLIENT_REQUEST_MAX_LAWYERS;
}

/**
 * The lawyer app's side of client requests (#511): the inbox, accepting (claiming) a request for
 * 24h, and passing on one. Who a request is for is ClientRequestMatchingSvc's rule; the first claim
 * wins in ClientRequestClaimRepo.claim. A claim that runs out lapses in ClientRequestSweepQueue.
 */
export default class ClientRequestLawyerSvc {
  /** inbox: routed to them, unclaimed, not passed. mine: ones they hold or are engaged on.
   * history: ones they held that ended. */
  static async list(lawyer: LawyerContext, query: { view: "inbox" | "mine" | "history"; page: number; limit: number }) {
    const profile = await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const fee = await feeOf(lawyer);
    if (query.view !== "inbox") {
      const { total, data } = await ClientRequestRepo.listHeldBy(lawyer.userId, query.view, query.page, query.limit,lawyer.organizationId);
      return { total, data: await Promise.all(data.map((r) => toDto(r, lawyer.userId, fee))) };
    }

    // The database finds the routed requests the client sent this lawyer by name; offeredTo() is
    // still the rule. Paged here, after it: the routed, unclaimed pool is small.
    const now = new Date();
    const candidates = await ClientRequestRepo.listRoutedFor(lawyer.userId, profile.country ?? "UK", now);
    // Several lawyers: one already on it is in their "mine" view, and a full one leaves the inbox
    // until a place frees up.
    const inbox = candidates.filter(
      (r) =>
        !r.claims.some((c) => c.lawyerId === lawyer.userId && c.outcome === null) &&
        openClaims(r).length < maxLawyersOf(r) &&
        ClientRequestLawyerSvc.offeredTo(r, lawyer.userId, profile, now),
    );
    const start = (query.page - 1) * query.limit;
    return { total: inbox.length, data: await Promise.all(inbox.slice(start, start + query.limit).map(async r =>
      toDto(r, lawyer.userId, fee, r.brief ? await ClientRequestBriefSvc.current(r.id, false) : null))) };
  }

  /** One request: routed to them and still open to joining (inside its 48h, with a place free), or
   * one they've held. */
  static async get(lawyer: LawyerContext, id: string) {
    const profile = await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request) throw NOT_FOUND();
    assertScopedWorkspace(request,lawyer);
    const held = request.claims.some((c) => c.lawyerId === lawyer.userId);
    const open =
      request.status === "ROUTED" && !!request.routingExpiresAt && request.routingExpiresAt > new Date() && openClaims(request).length < maxLawyersOf(request);
    if (!held && !(open && ClientRequestLawyerSvc.isFor(request, lawyer.userId, profile))) throw NOT_FOUND();
    // Rewritten first if the case changed and nobody has claimed it yet (#508).
    return toDto(request, lawyer.userId, await feeOf(lawyer), await ClientRequestBriefSvc.current(id), await engagementMoneyOf(request, lawyer.userId));
  }

  /**
   * Join (the lawyer app's Accept; several lawyers in phase 5): a place on the request, up to
   * CLIENT_REQUEST_MAX_LAWYERS at once, with 24h to quote. Joining again returns the request as it is.
   * Once it's full, every other matching lawyer is told it's gone from their inbox.
   */
  static async claim(lawyer: LawyerContext, id: string) {
    const profile = await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    // Whatever its status, so a lawyer who lost the race hears why rather than "not found".
    if (!request || !ClientRequestLawyerSvc.isFor(request, lawyer.userId, profile)) throw NOT_FOUND();
    assertScopedWorkspace(request,lawyer);
    // Only the lawyer the client named may join (and so see the names). Requests from before direct-only
    // went to many lawyers: nobody new joins those; a lawyer already on one gets it back as it is.
    if (!request.claims.some((c) => c.lawyerId === lawyer.userId) && !ClientRequestLawyerSvc.isDirectTo(request, lawyer.userId)) {
      throw new HttpError("The client didn't choose you for this request, so you can't accept it.", 403, "NOT_CHOSEN_LAWYER");
    }
    // Shown to them even at their limit (offeredTo), so the limit is said here rather than as "not found".
    const atCapacity = profile.capacityLimit !== null && profile.openCount >= profile.capacityLimit;
    if (atCapacity && !request.claims.some((c) => c.lawyerId === lawyer.userId && c.outcome === null)) {
      throw new HttpError(
        `You're on ${profile.openCount} client requests, your limit at once. Raise it in your profile, or finish one first.`,
        409,
        "CAPACITY_REACHED",
        { capacityLimit: profile.capacityLimit },
      );
    }
    // Their plan: a trial that's over, or this month's client requests already taken.
    await AccountLimitsSvc.assertCanTakeClientRequest(lawyer.userId);

    const joined = await ClientRequestClaimRepo.claim(id, lawyer.userId, lawyer.organizationId);
    if ("refused" in joined) {
      if (joined.refused === "JOINED") return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
      if (joined.refused === "FULL") {
        throw new HttpError(`${CLIENT_REQUEST_MAX_LAWYERS} lawyers are already on this request.`, 409, "REQUEST_FULL", { maxLawyers: CLIENT_REQUEST_MAX_LAWYERS });
      }
      const now = (await ClientRequestRepo.findForLawyer(id)) ?? request;
      throw new HttpError("This request can't be accepted now.", 409, "INVALID_REQUEST_STATUS", { status: now.status });
    }
    const { claim } = joined;

    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: lawyer.userId, action: "client_request.claimed", payload: { requestId: id, claimId: claim.id } });
    await SecurityAuditSvc.record({
      action: "client_request.claimed",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload: { requestId: id, claimId: claim.id },
    });

    if (joined.joined >= CLIENT_REQUEST_MAX_LAWYERS) {
      const after = (await ClientRequestRepo.findForLawyer(id))!;
      const on = new Set(openClaims(after).map((c) => c.lawyerId));
      const taken: ClientRequestTakenEvent = { requestId: id };
      for (const userId of await ClientRequestMatchingSvc.eligibleLawyerIds(id)) if (!on.has(userId)) emitToUser(userId, "client-request:taken", taken);
    }
    const updated: ClientRequestUpdatedEvent = { requestId: id, status: "CLAIMED", updatedAt: claim.claimedAt.toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);

    const after = (await ClientRequestRepo.findForLawyer(id))!;
    return toDto(after, lawyer.userId, await feeOf(lawyer));
  }

  /** Approves direct Korean intake after the selected lawyer confirms no conflict. */
  private static async approveKorean(lawyer: LawyerContext, id: string, noConflict: unknown, expectedGenerationId?:string) {
    if (lawyer.tenantCode !== "KR") throw NOT_FOUND();
    if (noConflict !== true) throw new HttpError("이해충돌 확인이 필요합니다.", 400, "CONFLICT_CHECK_REQUIRED");
    await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request || !isKrConsultationVersion(request.consentVersion) || request.requestedLawyerId !== lawyer.userId) throw NOT_FOUND();
    const claim = request.claims.find((held) => held.lawyerId === lawyer.userId);
    if (!claim || (claim.outcome !== null && claim.outcome !== "ENGAGED")) throw new HttpError("상담 요청 상태를 다시 확인하세요.", 409, "INVALID_REQUEST_STATUS");
    if (!claim.outcome && claim.expiresAt <= new Date()) throw ClientRequestLawyerSvc.claimExpired();
    if (request.consentVersion === KR_SCOPED_CONSENT && claim.organizationId !== lawyer.organizationId) throw NOT_FOUND();
    const notification = await approveKrConsultation({ requestId: id, caseId: request.caseId, claimId: claim.id, expectedGenerationId,
      clientId: request.clientId, lawyerId: lawyer.userId, organizationId: claim.organizationId });
    if (notification) {
      const updated: ClientRequestUpdatedEvent = { requestId: id, status: "ENGAGED", updatedAt: new Date().toISOString() };
      NotificationSvc.announce(notification);
      emitToUser(request.clientId, "client-request:updated", updated);
      emitToUser(lawyer.userId, "client-request:updated", updated);
      void KrApprovalEmail.deliver(notification.id).catch((err) => logger.error("Korean approval email dispatch failed", { err, notificationId: notification.id }));
    }
    return ClientRequestLawyerSvc.get(lawyer, id);
  }

  /**
   * The lawyer the client chose approves the case: the request is ENGAGED and the lawyer gets their own
   * seeded Case, with no quotation, payment or earning (EngagementStartSvc.afterApproved). Only the
   * lawyer the client sent it to, while they hold it (inside their 24h), and only after ticking that
   * they checked for a conflict: the tick is recorded in the audit log with who approved, nowhere else.
   * The client is told (bell and email). 400 CONFLICT_CHECK_REQUIRED without the tick; 409 DIRECT_ONLY
   * when the client didn't choose this lawyer, HAS_OPEN_QUOTE while a quote from before is still live,
   * CLAIM_EXPIRED after the hold, INVALID_REQUEST_STATUS when the request has moved on.
   */
  static async approve(lawyer: LawyerContext, id: string, noConflict: unknown, expectedGenerationId?:string) {
    if (lawyer.tenantCode === "KR") return ClientRequestLawyerSvc.approveKorean(lawyer, id, noConflict, expectedGenerationId);
    if (noConflict !== true) {
      throw new HttpError("Confirm you have checked for a conflict before approving.", 400, "CONFLICT_CHECK_REQUIRED");
    }
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"]);
    if (!ClientRequestLawyerSvc.isDirectTo(request, lawyer.userId)) {
      throw new HttpError("The client didn't choose you for this request, so you can't approve it.", 409, "DIRECT_ONLY");
    }
    const payload = { requestId: id, claimId: claim.id, noConflictConfirmed: true };
    // The tick goes into the case feed inside the approval's own transaction: no approval without it.
    const approved = await ClientRequestClaimRepo.approve({ id: claim.id, requestId: id, lawyerId: lawyer.userId }, new Date(), {
      caseId: request.caseId,
      action: "client_request.approved",
      payload,
    }, request.disclosure ? tx => EngagementStartSvc.captureSelectedCase(tx, id, request.caseId, claim.id, lawyer.userId, claim.organizationId, request.disclosure!) : undefined);
    if ("refused" in approved) {
      if (approved.refused === "HAS_OPEN_QUOTE") {
        throw new HttpError("A quote from before is still open on this request. It has to end before you can approve.", 409, "HAS_OPEN_QUOTE");
      }
      const current = await ClientRequestRepo.findForLawyer(id);
      throw new HttpError("This request can't be approved now.", 409, "INVALID_REQUEST_STATUS", { status: current?.status ?? request.status });
    }

    // The moment the case is shared with the lawyer. (record() logs and swallows its own failures, so
    // it can't stop the case being seeded; the case feed row above is the one that must not be lost.)
    await SecurityAuditSvc.record({
      action: "client_request.approved",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload,
    });
    await EngagementStartSvc.afterApproved(id, claim);
    const lawyerName = request.claims.find((c) => c.id === claim.id)?.lawyer.name ?? "";
    await ClientRequestNotifySvc.tellClientApproved({ requestId: id, caseId: request.caseId, clientId: request.clientId, lawyerName });
    const after = (await ClientRequestRepo.findForLawyer(id))!;
    return toDto(after, lawyer.userId, await feeOf(lawyer), after.brief, await engagementMoneyOf(after, lawyer.userId));
  }

  /** Whether the client sent this request to this lawyer, and to nobody else. */
  private static isDirectTo(r: LawyerRequest, lawyerId: string) {
    return r.requestedOnly && r.requestedLawyerId === lawyerId;
  }

  /**
   * The names behind the brief, for the conflict check (#512): the client and the case's other
   * parties. Only for a lawyer on the request (an open claim: inside the 24h, or quoted) until the
   * client picks someone; with several lawyers, each of them. Every read is audited, since it's the
   * first time the lawyer learns who the client is.
   */
  static async parties(lawyer: LawyerContext, id: string) {
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"]);
    await assertCaseFilingReviewed(request.caseId);
    if (isKrConsultationVersion(request.consentVersion)) {
      const granted = await ClientRequestRepo.consentedConflictNames(id, lawyer.userId, krSharingVersion(!!request.disclosure));
      if (!granted) throw new HttpError("이름 제공 동의가 필요합니다.", 403, "CONSENT_REQUIRED");
      await SecurityAuditSvc.record({ action: "client_request.parties_viewed", actorId: lawyer.userId, organizationId: lawyer.organizationId, targetType: "case", targetId: request.caseId, caseId: request.caseId, payload: { requestId: id, claimId: claim.id, parties: granted.conflictNames.length } });
      return { parties: granted.conflictNames.map((name) => ({ name })) };
    }
    if (request.disclosure) {
      const disclosure = readDisclosure(request.disclosure);
      if (disclosure.lawyerId !== lawyer.userId) throw NOT_FOUND();
      await SecurityAuditSvc.record({action:"client_request.parties_viewed",actorId:lawyer.userId,organizationId:lawyer.organizationId,targetType:"case",targetId:request.caseId,caseId:request.caseId,payload:{requestId:id,claimId:claim.id,parties:disclosure.conflictNames.length}});
      return {parties:disclosure.conflictNames.map(name => ({name}))};
    }
    const found = await ClientRequestRepo.findParties(id);
    if (!found) throw NOT_FOUND();
    const parties = [
      { name: found.client.name || found.client.username, role: "Client" },
      ...found.case.parties.map((p) => ({ name: p.name, role: p.designation })),
    ];
    await SecurityAuditSvc.record({
      action: "client_request.parties_viewed",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload: { requestId: id, claimId: claim.id, parties: parties.length },
    });
    return { parties };
  }

  /**
   * The full intake package (ADR 0018, docs/plans/client-side-compressed-meteor.md §3.3): the
   * live CaseIntake with real names/document names (no redaction — the lawyer is engaged and
   * already has full case access), plus the case's own fields, the client's transcript, its
   * documents with the client's notes, and the proof the client was asked for. Read-only. Only the lawyer engaged on this request, and only while ENGAGED (same
   * guard as copy()/close()); every read is audited, same reason as parties().
   */
  static async intakePackage(lawyer: LawyerContext, id: string): Promise<IntakePackageForLawyer> {
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, id, "This request isn't engaged.");
    await assertCaseFilingReviewed(request.caseId);
    if (request.disclosure) {
      const disclosure = readDisclosure(request.disclosure);
      if (disclosure.lawyerId !== lawyer.userId) throw NOT_FOUND();
      const lawyerCaseId = request.claims.find(c => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")?.lawyerCaseId ?? null;
      const approved = await handoffPackageDocuments(lawyerCaseId,lawyer.userId,request.caseId);
      const selected = new Set(disclosure.documentIds.map(id => approved.mapping.get(id)));
      const documents = approved.documents.filter(doc => selected.has(doc.id));
      await SecurityAuditSvc.record({action:"client_request.intake_package_viewed",actorId:lawyer.userId,organizationId:lawyer.organizationId,targetType:"case",targetId:request.caseId,caseId:request.caseId,payload:{requestId:id}});
      return {requestId:id,caseId:request.caseId,caseDetails:{title:lawyer.tenantCode === "KR" ? "상담 요청" : "Consultation request",caseAreas:[],ukJurisdiction:null,town:null,side:null,otherParties:[],clientNote:disclosure.clientNote ?? ""},intake:{...EMPTY_INTAKE,summary:disclosure.summary,status:"READY"},transcript:disclosure.transcript,documents,evidence:[]};
    }
    const found = await ClientRequestRepo.findForIntakePackage(id, lawyer.tenantCode !== "KR");
    if (!found) throw NOT_FOUND();

    const transcript: IntakePackageMessage[] = (await ClientRequestLawyerSvc.transcriptOf(found.caseId, found.case.consultations[0]?.id ?? null)).map((m) => ({
      id: m.id,
      role: m.role === "user" ? ("CLIENT" as const) : ("AI" as const),
      text: m.content,
      createdAt: m.createdAt.toISOString(),
    }));

    const lawyerCaseId = request.claims.find(c => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")?.lawyerCaseId ?? null;
    const approved = lawyer.tenantCode === "KR" ? await handoffPackageDocuments(lawyerCaseId, lawyer.userId, found.caseId) : null;
    const documents: IntakePackageDocument[] = approved?.documents ?? found.case.documents.map(d => {
      const note = openDocumentNote(d.clientNote);
      return { id: d.id, name: d.name, status: d.ragStatus, category: d.category,
        url: d.file?.s3Key ? documentFileUrl(d.file.s3Key, d.file.filename, { id: d.id, caseId: found.caseId }) : null,
        note, noteBy: note ? d.clientNoteBy ?? null : null, clientAnswer: answeredQuestion(d.evidenceQuestion) };
    });

    // A suggestion counts as added only while its document is still on the case.
    const documentIds = new Set(documents.map((d) => d.id));
    const evidence: IntakePackageEvidence[] = evidenceStateOf(await MissingEvidenceRepo.listClientIntake(found.caseId)).suggestions.map((s) => {
      const id = s.documentId && (approved ? approved.mapping.get(s.documentId) : s.documentId);
      const filled = id && documentIds.has(id) ? id : null;
      return { id: s.id, title: s.title, why: s.why, state: s.state === "ADDED" && !filled ? "OPEN" : s.state, documentId: filled };
    });

    const stored = await ClientIntakeRepo.find(found.caseId);
    const intake = (stored?.data as unknown as CaseIntake | null) ?? EMPTY_INTAKE;

    if (approved) {
      for (const group of [intake.people, intake.timeline, intake.facts, intake.goals, intake.concerns, intake.questionsForLawyer, intake.deadlines, intake.conflicts, intake.storySoFar]) {
        for (const row of group ?? []) for (const source of row.sources ?? []) {
          if (source.kind === "DOCUMENT" && source.documentId) source.documentId = approved.mapping.get(source.documentId) ?? null;
        }
      }
    }
    const caseAreas = (await CaseAreaSvc.refsOf(found.case.caseAreas)).map((a) => a.name);
    const supersededNames = new Set((stored?.redactionAliases ?? []).map(name => name.toLowerCase()));
    const caseDetails: IntakePackageCaseDetails = {
      title: intake.useCaseAreaForBriefTitle ? caseAreas.join(", ") || (lawyer.tenantCode === "KR" ? "사건 요약" : "Case summary") : found.case.caseName,
      caseAreas,
      ukJurisdiction: found.case.ukJurisdiction,
      town: found.case.jurisdiction,
      side: found.case.clientSide,
      otherParties: Array.from(new Map([
        ...found.case.parties.filter((party) => !supersededNames.has(party.name.toLowerCase()) && !intake.people?.some((p) => p.name.toLowerCase() === party.name.toLowerCase() &&
          (p.kind === "client" || (party.designation === "Opposing party" && p.kind && p.kind !== "opponent"))))
          .map((p) => ({ name: p.name, role: p.designation })),
        ...(intake.formFields?.opponents ?? []).map(({ name, role }) => ({ name, role })),
      ].map((p) => [p.name.toLowerCase(), p])).values()),
      clientNote: found.note,
    };

    await SecurityAuditSvc.record({
      action: "client_request.intake_package_viewed",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload: { requestId: id },
    });

    const own = openClientSummary(stored?.clientSummary);
    const clientSummary = own && stored?.clientSummaryAt ? { text: own, editedAt: stored.clientSummaryAt.toISOString() } : null;
    return { requestId: id, caseId: found.caseId, caseDetails, intake, transcript, documents, evidence, clientSummary };
  }

  /** The client's Interview, oldest first, client and AI turns only: the case's intake messages (the
   * story, the questions and the chat), or, on a case from before they existed, its consultation. */
  private static async transcriptOf(caseId: string, consultationId: string | null): Promise<{ id: string; role: string; content: string; createdAt: Date }[]> {
    const spoken = (m: { role: string }) => m.role === "user" || m.role === "assistant";
    const intake = (await IntakeChatRepo.listByCase(caseId)).filter(spoken);
    if (intake.length || !consultationId) return intake;
    return (await ChatRepo.listMessagesByConsultation(consultationId)).filter(spoken);
  }

  /**
   * Gives the request back (#512): a conflict, no capacity, or out of scope. The claim ends RELEASED
   * and the lawyer doesn't see the request again; their place frees up, as when a claim lapses. Allowed
   * until the client picks a quote. The note stays on the claim only: it may name the conflict, so
   * it's kept out of the case's activity feed and the audit log.
   */
  static async release(lawyer: LawyerContext, id: string, input: { reason: ReleaseReason; note?: string }) {
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"], { allowExpired: true });
    const now = new Date();
    const released = await ClientRequestClaimRepo.release(
      { id: claim.id, requestId: id, lawyerId: lawyer.userId },
      { reason: input.reason, note: input.note?.trim() || null },
      now,
    );
    if (!released) {
      const current = await ClientRequestRepo.findForLawyer(id);
      throw new HttpError("This request can't be released now.", 409, "INVALID_REQUEST_STATUS", { status: current?.status ?? request.status });
    }

    const payload = { requestId: id, claimId: claim.id, reason: input.reason };
    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: lawyer.userId, action: "client_request.released", payload });
    await SecurityAuditSvc.record({
      action: "client_request.released",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload,
    });
    // Several lawyers: others may still be on it, one with a quote, so the client hears what they'd see.
    const updated: ClientRequestUpdatedEvent = { requestId: id, status: (await ClientRequestRepo.shownStatus(id)) ?? "ROUTED", updatedAt: now.toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);

    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  /**
   * Saves the lawyer's quotation as a draft (PUT /client-requests/:id/quotation): the type, the
   * amount the client pays, the message and when it expires (the client accepts and pays before then;
   * at most QUOTATION_MAX_VALIDITY_DAYS away). Priced with the tenant's platform fee as it is now, so
   * the app can show what the lawyer receives once it's deducted. Inside the 24h after joining, until sent.
   * A fixed fee needs an amount; a first consultation may be free. Nothing is charged to the lawyer,
   * so no card on file is needed.
   */
  static async saveQuotation(lawyer: LawyerContext, id: string, input: QuotationInput) {
    if (lawyer.tenantCode === "PH") throw new HttpError("Lawyer quotes are unavailable in the Philippines.", 410, "QUOTATIONS_REMOVED");
    const now = new Date();
    const draft = ClientRequestLawyerSvc.draftOf(input, now, lawyer.tenantCode);
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"]);
    if (isKrConsultationVersion(request.consentVersion)) throw new HttpError("이 요청에서는 견적을 사용할 수 없습니다.", 410, "QUOTATIONS_REMOVED");
    const terms = await PayoutSettingsSvc.forTenantCode(lawyer.tenantCode);
    const saved = await QuotationRepo.saveDraft({ id: claim.id, requestId: id, lawyerId: lawyer.userId }, draft, terms, now);
    if ("refused" in saved) throw await ClientRequestLawyerSvc.quotationRefused(saved.refused, id, request.status, claim.expiresAt, now);
    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  /** The draft a quotation input makes, checked: in the site's currency (GBP on UK, KRW on KR) and
   * within its ceiling, a fixed fee needs an amount, and the expiry is in the future and at most
   * QUOTATION_MAX_VALIDITY_DAYS away. */
  private static draftOf(input: QuotationInput, now: Date, tenantCode: TenantCode): QuotationDraft {
    const currency = requestCurrencyOf(tenantCode);
    if (input.amount.currency !== currency) throw new HttpError(`Quote in ${currency} on this site.`, 400, "QUOTE_CURRENCY_MISMATCH", { currency });
    if (input.amount.amountMinor > quoteMaxMinorOf(currency)) throw new HttpError("That amount is too large. Check it for an extra zero.", 400, "QUOTE_AMOUNT_TOO_LARGE");
    if (input.type === "FIXED_FEE" && input.amount.amountMinor <= 0) throw new HttpError("A fixed fee needs an amount.", 400);
    const expiresAt = new Date(input.expiresAt);
    if (!(expiresAt > now)) throw new HttpError("Choose an expiry in the future.", 400, "QUOTATION_EXPIRY_INVALID");
    if (expiresAt.getTime() - now.getTime() > QUOTATION_MAX_VALIDITY_DAYS * DAY_MS) {
      throw new HttpError(`A quote can be valid for at most ${QUOTATION_MAX_VALIDITY_DAYS} days.`, 400, "QUOTATION_EXPIRY_INVALID");
    }
    return { type: input.type, amountMinor: input.amount.amountMinor, currency: input.amount.currency, message: input.message.trim(), expiresAt };
  }

  /** A quotation went out: the case's activity, and the client told. */
  private static async quoted(lawyer: LawyerContext, request: { id: string; caseId: string; clientId: string }, claimId: string, sent: Quotation, now: Date) {
    await OrganizationRepo.writeAudit({
      caseId: request.caseId,
      actorId: lawyer.userId,
      action: "client_request.quoted",
      payload: { requestId: request.id, claimId, quotationId: sent.id, type: sent.type, serviceFeeMinor: sent.serviceFeeMinor, totalAmountMinor: sent.totalAmountMinor },
    });
    const updated: ClientRequestUpdatedEvent = { requestId: request.id, status: "QUOTED", updatedAt: now.toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);
  }

  /**
   * Sends the draft to the client (POST /client-requests/:id/quotation/send), once: SENT, with the
   * platform fee worked out again from the tenant's terms now and fixed from here on. Inside the 24h
   * after joining and before its expiry. The client sees it with the lawyer's public profile.
   */
  static async sendQuotation(lawyer: LawyerContext, id: string) {
    if (lawyer.tenantCode === "PH") throw new HttpError("Lawyer quotes are unavailable in the Philippines.", 410, "QUOTATIONS_REMOVED");
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"]);
    if (isKrConsultationVersion(request.consentVersion)) throw new HttpError("이 요청에서는 견적을 사용할 수 없습니다.", 410, "QUOTATIONS_REMOVED");
    const now = new Date();
    const sent = await QuotationRepo.send({ id: claim.id, requestId: id }, await PayoutSettingsSvc.forTenantCode(lawyer.tenantCode), now);
    if ("refused" in sent) throw await ClientRequestLawyerSvc.quotationRefused(sent.refused, id, request.status, claim.expiresAt, now);
    await ClientRequestLawyerSvc.quoted(lawyer, request, claim.id, sent, now);
    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  /**
   * Drafts and sends in one go (POST /client-requests/:id/quote, the lawyer app's one-step form), in
   * one transaction: sent, or refused with nothing saved. Older apps don't send an expiry, so one
   * defaults to QUOTATION_DEFAULT_VALIDITY_DAYS from now.
   */
  static async quote(lawyer: LawyerContext, id: string, input: Omit<QuotationInput, "expiresAt"> & { expiresAt?: QuotationInput["expiresAt"] }) {
    if (lawyer.tenantCode === "PH") throw new HttpError("Lawyer quotes are unavailable in the Philippines.", 410, "QUOTATIONS_REMOVED");
    const now = new Date();
    const draft = ClientRequestLawyerSvc.draftOf({ ...input, expiresAt: input.expiresAt ?? new Date(now.getTime() + QUOTATION_DEFAULT_VALIDITY_DAYS * DAY_MS) }, now, lawyer.tenantCode);
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"]);
    if (isKrConsultationVersion(request.consentVersion)) throw new HttpError("이 요청에서는 견적을 사용할 수 없습니다.", 410, "QUOTATIONS_REMOVED");
    const sent = await QuotationRepo.saveAndSend({ id: claim.id, requestId: id, lawyerId: lawyer.userId }, draft, await PayoutSettingsSvc.forTenantCode(lawyer.tenantCode), now);
    if ("refused" in sent) throw await ClientRequestLawyerSvc.quotationRefused(sent.refused, id, request.status, claim.expiresAt, now);
    await ClientRequestLawyerSvc.quoted(lawyer, request, claim.id, sent, now);
    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  /** Takes back a sent quotation before the client accepts it (POST .../quotation/withdraw): it's
   * WITHDRAWN and the lawyer's claim ends RELEASED, as giving the request back does. */
  static async withdrawQuotation(lawyer: LawyerContext, id: string) {
    const { request, claim } = await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["ROUTED"], { allowExpired: true });
    const now = new Date();
    if (!(await QuotationRepo.withdraw({ id: claim.id, requestId: id, lawyerId: lawyer.userId }, now))) {
      throw new HttpError("There's no sent quote to withdraw.", 409, "INVALID_REQUEST_STATUS", { status: request.status });
    }
    const payload = { requestId: id, claimId: claim.id, reason: "QUOTE_WITHDRAWN" };
    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: lawyer.userId, action: "client_request.quote_withdrawn", payload });
    // Like giving the request back: the lawyer loses the party names with their claim.
    await SecurityAuditSvc.record({
      action: "client_request.released",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload,
    });
    const updated: ClientRequestUpdatedEvent = { requestId: id, status: "ROUTED", updatedAt: now.toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);
    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  private static async quotationRefused(refused: QuotationRefusal, id: string, status: ClientRequestStatus, claimExpiresAt: Date, now: Date) {
    if (refused === "SENT") return new HttpError("You've already sent a quote on this request.", 409, "INVALID_REQUEST_STATUS", { status: "QUOTED" });
    if (refused === "EXPIRED") return new HttpError("This quote's expiry has passed. Choose a later one.", 409, "QUOTATION_EXPIRED");
    const current = await ClientRequestRepo.findForLawyer(id);
    if (current?.status === "ROUTED" && claimExpiresAt <= now) return ClientRequestLawyerSvc.claimExpired();
    return new HttpError("This request can't be quoted now.", 409, "INVALID_REQUEST_STATUS", { status: current?.status ?? status });
  }

  /**
   * Retries the per-case fee once the card has been updated (#513). Only while CONFIRMED with a failed
   * charge, by the lawyer holding it. Never charges twice: a fee that went through engages the request
   * and isn't taken again, and two retries at once can't both run. 402 CHARGE_FAILED when it fails again.
   */
  static async retryCharge(lawyer: LawyerContext, id: string) {
    await ClientRequestLawyerSvc.heldClaim(lawyer, id, ["CONFIRMED"]);
    const fee = await OrganizationChargeRepo.findFeeForRequest(id);
    if (!fee || fee.status !== "FAILED") {
      const status = fee?.status === "PENDING" ? "being charged already" : "not waiting on a retry";
      throw new HttpError(`The introduction fee is ${status}.`, 409, "INVALID_REQUEST_STATUS", { status: "CONFIRMED", chargeStatus: fee?.status ?? null });
    }
    const outcome = await OrganizationChargeSvc.attempt(fee.id);
    if (outcome === null) throw new HttpError("The introduction fee is being charged already.", 409, "INVALID_REQUEST_STATUS", { status: "CONFIRMED" });
    if (outcome === "FAILED") {
      const after = await OrganizationChargeRepo.findById(fee.id);
      throw new HttpError(after?.failureReason ?? "The card was declined.", 402, "CHARGE_FAILED");
    }
    return toDto((await ClientRequestRepo.findForLawyer(id))!, lawyer.userId, await feeOf(lawyer));
  }

  /**
   * "Copy to my workspace" (#514) — RETIRED. Every engagement now seeds the lawyer their own Case
   * from the client's at the moment it's engaged (CaseSeedSvc.seed, recorded as the engaged claim's
   * `lawyerCaseId` and shown on the request as `engagement.lawyerCaseId`), so a manual copy has
   * nothing left to do. Always 410 COPY_RETIRED, deliberately, for every caller and every request:
   * nothing is looked up, queued or recorded, so the answer can't be used to probe which requests
   * exist. Copies made before retirement (ClientRequest.copyCaseId) are untouched and still metered
   * (EngagementAiBudgetSvc).
   */
  static async copy(_lawyer: LawyerContext, _id: string): Promise<never> {
    throw new HttpError(
      "Copy to my workspace has been retired: you already have your own case for this engagement, made for you when you were engaged. Open it from the request (engagement.lawyerCaseId).",
      410,
      "COPY_RETIRED",
    );
  }

  /**
   * Buys an AI top-up pack for the engagement (#516). The route has already required the lawyer's
   * explicit approval (approved: true). Only the lawyer it's engaged on, while ENGAGED; charged to
   * the same payer as the per-case fee (the claim's firm, or their own card), see
   * OrganizationChargeSvc.buyTopUp. Recorded in the case activity feed and the security audit log
   * before it's charged, so the approval is kept even if the card is then declined.
   */
  static async topUp(lawyer: LawyerContext, id: string, input: { packId: string }) {
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, id, "Top up once you're engaged on this request.");
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")!;
    const payload = { requestId: id, packId: input.packId };
    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: lawyer.userId, action: "client_request.ai_top_up_approved", payload });
    await SecurityAuditSvc.record({
      action: "client_request.ai_top_up_approved",
      actorId: lawyer.userId,
      organizationId: claim.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload,
    });
    const charge = await OrganizationChargeSvc.buyTopUp({ tenantCode: lawyer.tenantCode, requestId: id, organizationId: claim.organizationId, lawyerId: lawyer.userId, packId: input.packId });
    return chargeDto({ ...charge, refunds: [] }, claim.lawyer.name);
  }

  /**
   * The client's payment for this lawyer's quote, as an invoice for their records: who paid for
   * what, the fee split and any refunds. Only the lawyer engaged on it, while ENGAGED or after it
   * closed. `invoice` is null when nothing was paid through ilovelawyer (a free first consultation,
   * or a request accepted before quotation payments).
   */
  static async invoice(lawyer: LawyerContext, id: string): Promise<{ invoice: QuotationInvoice | null }> {
    await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request || !request.claims.some((c) => c.lawyerId === lawyer.userId)) throw NOT_FOUND();
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED");
    if (!claim) throw new HttpError("This request isn't engaged.", 409, "INVALID_REQUEST_STATUS", { status: request.status });
    const quotation = claim.quotation;
    const payment = quotation ? await QuotationPaymentRepo.findPaid(quotation.id) : null;
    if (!quotation || !payment) return { invoice: null };

    const firm = claim.organizationId ? await OrganizationRepo.findById(claim.organizationId) : null;
    const lawyerName = claim.lawyer.name ?? "";
    const issuedAt = payment.succeededAt ?? quotation.paidAt ?? payment.createdAt;
    const money = (amountMinor: number) => ({ amountMinor, currency: payment.currency as "GBP" });
    return {
      invoice: {
        number: `INV-${issuedAt.toISOString().slice(0, 10).replace(/-/g, "")}-${payment.id.slice(0, 8).toUpperCase()}`,
        status: payment.status === "SUCCEEDED" ? "PAID" : (payment.status as QuotationInvoice["status"]),
        issuedAt: issuedAt.toISOString(),
        payee: { name: firm?.name ?? lawyerName, lawyerName },
        client: { name: request.client.name || request.client.username },
        caseName: request.case.caseName,
        quoteType: quotation.type,
        description: quotation.message,
        serviceFee: money(payment.serviceFeeMinor),
        platformFee: money(payment.platformFeeMinor),
        total: money(payment.amountMinor),
        refunded: money(payment.refundedMinor),
        lawyerRefunded: money(payment.refunds.reduce((sum, r) => sum + r.serviceFeeMinor, 0)),
        payment: { provider: payment.provider, reference: payment.paymentIntentId ?? payment.id },
      },
    };
  }

  /** The engagement's AI budget meter (#515): what's included, any top-ups, what's been spent on
   * the lawyer's own Case for the engagement (meteredCaseIdOf), and whether AI work can still run. */
  static async aiBudget(lawyer: LawyerContext, id: string) {
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, id, "This request isn't engaged.");
    return EngagementAiBudgetSvc.forRequest(id, meteredCaseIdOf(request));
  }

  /**
   * The lawyer closes the engagement (#519). Their workspace copy, if they made one, stays theirs.
   * The client can also end it from their side (ClientRequestSvc.end).
   *
   * A paid engagement closes with an outcome (400 CLOSE_OUTCOME_REQUIRED without); one with nothing
   * paid through ilovelawyer is WORK_FINISHED without one. WORK_FINISHED doesn't close it yet: the
   * client is asked to confirm the work is finished, with `note` as the lawyer's note to them
   * (EngagementCompletionSvc), and it stays ENGAGED, the lawyer keeping their access, until they do or
   * ENGAGEMENT_COMPLETION_CONFIRM_DAYS pass (409 COMPLETION_PENDING when already asked). CANT_CONTINUE
   * is a Lawyer Exit (#972), which closes it at once (ENGAGED -> CLOSED, access removed). Nothing is
   * refunded automatically: an admin decides the refund from the reason and any work claimed (at most
   * the lawyer's share: 400 CLAIM_EXCEEDS_FEE). The Lawyer Exit's notes may name the other party, so they stay on the exit
   * only: never in the case's activity feed or the audit log. The client is told by bell and email.
   */
  static async close(
    lawyer: LawyerContext,
    id: string,
    input: { outcome?: CloseOutcome; note?: string; reason?: ReleaseReason; workDone?: boolean; claimed?: { amountMinor: number; currency: string }; claimNote?: string },
  ) {
    const request = await ClientRequestLawyerSvc.engagedRequest(lawyer, id, "This request isn't engaged.");
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")!;
    const payment = claim.quotation ? await QuotationPaymentRepo.findPaid(claim.quotation.id) : null;
    if (payment && !input.outcome) {
      throw new HttpError("Choose whether the work is finished or you can't continue.", 400, "CLOSE_OUTCOME_REQUIRED");
    }
    const outcome: CloseOutcome = input.outcome ?? "WORK_FINISHED";
    const note = input.note?.trim() || null;
    const now = new Date();

    if (outcome === "WORK_FINISHED") {
      await EngagementCompletionSvc.request({ requestId: id, caseId: request.caseId, clientId: request.clientId, lawyerId: lawyer.userId, lawyerName: claim.lawyer.name ?? "", note }, now);
      const after = (await ClientRequestRepo.findForLawyer(id))!;
      return toDto(after, lawyer.userId, await feeOf(lawyer), after.brief, await engagementMoneyOf(after, lawyer.userId));
    }

    // Work claimed only means something on money paid through ilovelawyer.
    const workDone = !!input.workDone && !!payment;
    if (workDone && payment && input.claimed!.amountMinor > payment.serviceFeeMinor) {
      throw new HttpError(`You can claim at most your share of the fee, ${moneyText(payment.serviceFeeMinor, payment.currency)}.`, 400, "CLAIM_EXCEEDS_FEE", {
        maximum: { amountMinor: payment.serviceFeeMinor, currency: payment.currency },
      });
    }
    const exit = {
      caseId: request.caseId,
      clientId: request.clientId,
      lawyerId: lawyer.userId,
      organizationId: claim.organizationId,
      paymentId: payment?.id ?? null,
      reason: input.reason!,
      note,
      workDone,
      claimedMinor: workDone ? input.claimed!.amountMinor : null,
      claimNote: workDone ? input.claimNote!.trim() : null,
      currency: payment?.currency ?? "GBP",
      status: initialLawyerExitStatus(payment),
    };
    const closed = await ClientRequestRepo.close(id, "LAWYER", now, { exit });
    if (!closed.closed) {
      const current = await ClientRequestRepo.findForLawyer(id);
      throw new HttpError("This request isn't engaged.", 409, "INVALID_REQUEST_STATUS", { status: current?.status ?? request.status });
    }

    await EngagementAccessSvc.revoke({ requestId: id, caseId: request.caseId, lawyerId: lawyer.userId });
    // A Lawyer Exit's reason is a category; its note stays on the exit.
    const payload = { requestId: id, closedBy: "LAWYER", outcome, reason: closed.exit!.reason, workDone: closed.exit!.workDone };
    await OrganizationRepo.writeAudit({ caseId: request.caseId, actorId: lawyer.userId, action: "client_request.closed", payload });
    await SecurityAuditSvc.record({
      action: "client_request.closed",
      actorId: lawyer.userId,
      organizationId: lawyer.organizationId,
      targetType: "case",
      targetId: request.caseId,
      caseId: request.caseId,
      payload,
    });
    const updated: ClientRequestUpdatedEvent = { requestId: id, status: "CLOSED", updatedAt: now.toISOString() };
    emitToUser(request.clientId, "client-request:updated", updated);
    await ClientRequestNotifySvc.tellClientClosed({
      requestId: id,
      caseId: request.caseId,
      clientId: request.clientId,
      lawyerName: claim.lawyer.name ?? "",
      exit: { status: closed.exit!.status, paid: !!payment },
    });
    await LawyerExitSvc.start(closed.exit!);
    for (const walletId of await WalletRepo.walletsForRequest(id)) await WalletSvc.changedById(walletId);

    const after = (await ClientRequestRepo.findForLawyer(id))!;
    return toDto(after, lawyer.userId, await feeOf(lawyer), after.brief, await engagementMoneyOf(after, lawyer.userId));
  }


  /** `id` is ENGAGED and `lawyer` is the one it's engaged on — what both copy() and close() need
   * before touching the live case. 404 when they've never held it; 409 `message` otherwise. */
  static async engagedRequest(lawyer: LawyerContext, id: string, message: string) {
    await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request || !request.claims.some((c) => c.lawyerId === lawyer.userId)) throw NOT_FOUND();
    assertScopedWorkspace(request,lawyer);
    if (request.status !== "ENGAGED" || !request.claims.some((c) => c.lawyerId === lawyer.userId && c.outcome === "ENGAGED")) {
      throw new HttpError(message, 409, "INVALID_REQUEST_STATUS", { status: request.status });
    }
    return request;
  }

  /** Pass: the lawyer stops seeing the request. Nothing else about it changes, unless the client sent
   * it to them by name (every request now): then it ends, and the client is told to ask another lawyer.
   * A lawyer holding it releases it instead (#512). The reason
   * and note they give are kept for ilovelawyer staff and never shown to the client; a pass with
   * neither stores nothing. */
  static async pass(lawyer: LawyerContext, id: string, input: { reason?: PassReason; note?: string } = {}) {
    const profile = await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request || !ClientRequestLawyerSvc.isFor(request, lawyer.userId, profile)) throw NOT_FOUND();
    if (request.claims.some((c) => c.lawyerId === lawyer.userId && c.outcome === null)) {
      throw new HttpError("You hold this request. Release it instead.", 409, "INVALID_REQUEST_STATUS", { status: request.status });
    }
    const said = { reason: input.reason ?? null, note: input.note?.trim() || null };
    await ClientRequestRepo.exclude(id, lawyer.userId, said.reason || said.note ? said : undefined);
    if (request.requestedOnly && request.requestedLawyerId === lawyer.userId) {
      if (isKrConsultationVersion(request.consentVersion)) {
        await ClientRequestRepo.endKrDirect(id, lawyer.userId);
      } else {
        await ClientRequestNotifySvc.endDirect(id);
      }
    }
  }

  /**
   * The lawyer's open claim on the request, while it's in one of `statuses`. 404 when they've never
   * held it (so it can't be probed), 409 INVALID_REQUEST_STATUS when their claim ended or the request
   * has moved on, 409 CLAIM_EXPIRED when an unquoted claim's 24h is over but the sweep hasn't lapsed
   * it yet. A quoted claim doesn't expire: it waits for the client.
   */
  private static async heldClaim(lawyer: LawyerContext, id: string, statuses: ClientRequestStatus[], opts: { allowExpired?: boolean } = {}) {
    await ClientRequestLawyerSvc.assertVerifiedLawyer(lawyer);
    const request = await ClientRequestRepo.findForLawyer(id);
    if (!request || !request.claims.some((c) => c.lawyerId === lawyer.userId)) throw NOT_FOUND();
    const claim = request.claims.find((c) => c.lawyerId === lawyer.userId && c.outcome === null);
    assertScopedWorkspace(request,lawyer);
    if (!claim || !statuses.includes(request.status)) {
      throw new HttpError("You no longer hold this request.", 409, "INVALID_REQUEST_STATUS", { status: request.status });
    }
    if (!opts.allowExpired && !claim.quotedAt && claim.expiresAt <= new Date()) throw ClientRequestLawyerSvc.claimExpired();
    return { request, claim };
  }

  private static claimExpired() {
    return new HttpError("Your 24-hour hold on this request has ended.", 409, "CLAIM_EXPIRED");
  }

  /** Whether the request is one this lawyer is matched to (whatever state it's in now), or one
   * they've held. */
  private static isFor(r: LawyerRequest, lawyerId: string, profile: LawyerProfileRow & { openCount: number }) {
    if (r.claims.some((c) => c.lawyerId === lawyerId)) return true;
    return ClientRequestLawyerSvc.offeredTo(r, lawyerId, profile);
  }

  /** Whether the request is offered to this lawyer, on their own site, unless they passed on it.
   * One the client sent them by name was checked against them when it was sent (assertLawyerTakes),
   * so it stays theirs to see and answer even if they pause, fill their capacity or change their
   * practice areas afterwards (#1054): pausing stops new requests, not ones already sent. Capacity is
   * still enforced when they accept it (claim). Any other request goes by matches(). */
  private static offeredTo(r: LawyerRequest, lawyerId: string, profile: LawyerProfileRow & { openCount: number }, now: Date = new Date()) {
    if (r.excludedLawyerIds.includes(lawyerId)) return false;
    if (siteOf(r) !== (profile.country ?? "UK")) return false;
    if (ClientRequestLawyerSvc.isDirectTo(r, lawyerId)) return true;
    return ClientRequestMatchingSvc.matches(profile, criteriaOf(r), now);
  }

  /** Client requests are for lawyers on a site that has them (CLIENT_REQUESTS_OPEN_TENANTS: UK, KR),
   * registered on that same site, whose registration has been verified (#506).
   * `openCount` (requests they're on or engaged on) makes the result usable as LawyerForMatching
   * directly — it only matters against capacity on a request this lawyer doesn't already hold,
   * since every call site here checks `held` (their own claim) before falling back to matches(). */
  private static async assertVerifiedLawyer(lawyer: LawyerContext): Promise<LawyerProfileRow & { openCount: number }> {
    const who = await LawyerProfileRepo.findLawyerTenant(lawyer.userId);
    if (!who || who.role !== "LAWYER") throw new HttpError("Client requests are for lawyer accounts", 403, "NOT_A_LAWYER");
    if (!CLIENT_REQUESTS_OPEN_TENANTS.has(lawyer.tenantCode)) {
      throw new HttpError("Client requests aren't available on this site yet", 403, "NOT_UK_TENANT");
    }
    const profile = await LawyerProfileRepo.find(lawyer.userId);
    // A lawyer registered on one site never sees another site's clients.
    if (!profile || profile.verificationStatus !== "VERIFIED" || (profile.country ?? "UK") !== lawyer.tenantCode) {
      throw new HttpError("You can see client requests once we've verified your registration.", 403, "LAWYER_NOT_VERIFIED");
    }
    const openCount = (await LawyerProfileRepo.countOpenForLawyers([lawyer.userId])).get(lawyer.userId) ?? 0;
    return { ...profile, openCount };
  }
}
