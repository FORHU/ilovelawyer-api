import type { ClientPayment } from "@prisma/client";
import type Stripe from "stripe";
import ClientPaymentRepo from "../repositories/client-payment.repository";
import ClientBillingAdminSvc from "./client-billing-admin.service";
import OrganizationCardSvc from "./organization-card.service";
import { payerOf } from "../repositories/organization-billing.repository";
import { tenantFor } from "../payments/forhu-payment";
import OrganizationChargeSvc from "./organization-charge.service";
import { ORGANIZATION_CHARGE_PURPOSE, ORGANIZATION_REFUND_PURPOSE } from "../payments/organization-card-provider";
import ClientRequestAdminSvc from "./client-request-admin.service";
import QuotationPaymentSvc from "./quotation-payment.service";
import WalletSvc from "./wallet.service";
import { QUOTATION_PAYMENT_PURPOSE, QUOTATION_REFUND_PURPOSE } from "../payments/quotation-payment-provider";
import { clientPaymentProvider, outcomeOfSession, type ClientCheckout } from "../payments/client-payment-provider";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { CLIENT_URL, USER_APP_URL } from "../config";
import ClientPricingSvc from "./client-pricing.service";
import { clientAiUnlimited } from "../constants/client-sites.constants";

const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });

type TestOutcome = "decline" | undefined;

const EXPIRED_REASON = "The payment page expired before you paid. Nothing was charged.";
const FAILED_REASON = "Your payment didn't go through. Nothing was charged.";

/** What the app needs to show Stripe's payment form, or null when the payment already settled. */
function checkoutDto(checkout: ClientCheckout | null) {
  return checkout ? { provider: "STRIPE" as const, clientSecret: checkout.clientSecret, publishableKey: checkout.publishableKey } : null;
}

/** The client app origin Stripe should send the client back to: the caller's own when it's a known
 * app origin (USER_APP_URL, or CLIENT_URL, which CORS already checked it against), else the first
 * USER_APP_URL. */
export function returnOrigin(requestOrigin: string | undefined): string {
  const origin = requestOrigin?.replace(/\/$/, "");
  if (origin && (USER_APP_URL.includes(origin) || CLIENT_URL.includes(origin))) return origin;
  if (USER_APP_URL[0]) return USER_APP_URL[0];
  throw new HttpError("USER_APP_URL isn't set, so there's nowhere to come back to after paying", 500, "USER_APP_URL_MISSING");
}

export interface StartedPayment {
  payment: ClientPayment;
  checkout: ClientCheckout | null;
}

/**
 * Paying for the client app: chat-credit top-ups on a case, with an optional promo code. Cases
 * themselves are free and start with the tenant's credits (ClientCaseSvc.create); CASE payments
 * are only history from when they weren't. Chat credits live on the case (Case.clientCredits),
 * and each message to the AI takes one (spendCredit).
 *
 * Every payment goes through clientPaymentProvider() (payments/client-payment-provider.ts) and is
 * stored as a ClientPayment, failed ones included. The dummy settles at once. Stripe starts PENDING
 * with a checkout the app shows; the payment settles on Stripe's webhook (handleStripeEvent) or when
 * the app asks after the client paid (paymentStatus), whichever comes first. A PENDING top-up adds
 * no credits until it's paid.
 */
export default class ClientBillingSvc {
  /** The prices an admin set for this client's tenant (ClientPricingSvc): the case, the active
   * packs and the default pack. */
  static async pricing(userId: string) {
    return ClientPricingSvc.priceList(await ClientPricingSvc.tenantIdForClient(userId));
  }

  /** What a top-up pack costs this client, with a promo code applied if it can be. */
  static async quoteTopUp(userId: string, packId: string, promoCode?: string) {
    const tenantId = await ClientPricingSvc.tenantIdForClient(userId);
    const pack = (await ClientPricingSvc.priceList(tenantId)).topUpPacks.find((p) => p.id === packId);
    if (!pack) throw new HttpError("No such top-up pack", 400);
    const { amountMinor: price, currency } = pack.price;
    const quote = (discountMinor: number, promo: { code: string; applied: boolean; message: string } | null) => ({
      packId: pack.id,
      price: money(price, currency),
      discount: money(discountMinor, currency),
      total: money(price - discountMinor, currency),
      credits: pack.credits,
      promo,
    });
    const code = promoCode?.trim();
    if (!code) return quote(0, null);

    const check = await ClientPricingSvc.checkPromo(tenantId, userId, code, pack.price);
    if (!check.ok) return quote(0, { code: check.code, applied: false, message: check.message });
    const { promo, discountMinor } = check;
    return quote(discountMinor, { code: promo.code, applied: true, message: `${promo.code} applied: ${promo.description}.` });
  }

  /** The caller has already checked the case is this client's. A code that doesn't apply is refused
   * rather than silently charging the full price. With the dummy the credits are added now; with
   * Stripe they're added when the payment settles, so `credits` is the balance as it stands
   * (unchanged until then). */
  static async topUp(userId: string, caseId: string, input: { packId: string; promoCode?: string; testOutcome?: TestOutcome; origin?: string }) {
    const quote = await ClientBillingSvc.quoteTopUp(userId, input.packId, input.promoCode);
    if (quote.promo && !quote.promo.applied) throw new HttpError(quote.promo.message, 400, "PROMO_NOT_APPLIED");
    const { payment, checkout } = await ClientBillingSvc.start(userId, {
      caseId,
      amountMinor: quote.total.amountMinor,
      currency: quote.total.currency,
      credits: quote.credits,
      promoCode: quote.promo?.code ?? null,
      description: `${quote.credits} chat credits on ilovelawyer`,
      testOutcome: input.testOutcome,
      origin: input.origin,
    });
    // A paid top-up's credits went in with the payment (ClientPaymentRepo.create); a PENDING one's
    // go in when it settles.
    const credits = await ClientPaymentRepo.creditsOf(caseId);
    return { paymentId: payment.id, status: payment.status, credits, added: quote.credits, amount: quote.total, checkout: checkoutDto(checkout) };
  }

  /**
   * Where one of the client's payments stands. A PENDING Stripe payment is checked with Stripe first
   * and settled if it has moved on, so the app learns the outcome straight after the client pays,
   * without waiting for the webhook (and locally, where no webhook arrives).
   */
  static async paymentStatus(userId: string, paymentId: string) {
    let payment = await ClientPaymentRepo.findForUser(paymentId, userId);
    if (!payment) throw new HttpError("Payment not found", 404);
    if (payment.status === "PENDING" && payment.externalId) {
      await ClientBillingSvc.settleFromStripe(payment);
      payment = (await ClientPaymentRepo.findForUser(paymentId, userId))!;
    }
    return {
      paymentId: payment.id,
      kind: payment.kind,
      status: payment.status,
      amount: money(payment.amountMinor, payment.currency),
      credits: payment.credits,
      caseId: payment.caseId,
      failureReason: payment.failureReason,
    };
  }

  /**
   * One verified Stripe webhook event (POST /api/webhooks/stripe). Checkout events settle the payment
   * they name (or, in setup mode, save a law firm's card), and refund events update an admin's refund; everything else is acknowledged and ignored. An event for a payment this server doesn't
   * have (another environment sharing the Stripe account) is ignored. Retried deliveries are ruled
   * out before this runs (StripeWebhookSvc).
   */
  static async handleStripeEvent(event: Stripe.Event): Promise<void> {
    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded":
      case "checkout.session.async_payment_failed":
      case "checkout.session.expired": {
        const session = event.data.object as Stripe.Checkout.Session;
        // A law firm adding its card (OrganizationCardSvc), not a client payment. Only completion
        // matters: an abandoned setup changes nothing.
        if (session.mode === "setup") {
          if (event.type === "checkout.session.completed") {
            // The payer the session says it's for: its card is read from that payer's Stripe account.
            const claimed = payerOf(session.metadata?.organizationId, session.metadata?.lawyerId) ?? undefined;
            await OrganizationCardSvc.applyStripeSetupSession(session.id, undefined, claimed);
          }
          break;
        }
        const paymentId = session.metadata?.paymentId ?? session.client_reference_id;
        const payment = paymentId ? await ClientPaymentRepo.findById(paymentId) : null;
        if (!payment || payment.provider !== "STRIPE" || payment.externalId !== session.id) {
          logger.info("Stripe webhook: no payment of ours for this session", { eventId: event.id, sessionId: session.id });
          break;
        }
        if (event.type === "checkout.session.async_payment_failed") {
          await ClientPaymentRepo.settle(payment.id, { paid: false, reason: FAILED_REASON });
        } else if (event.type === "checkout.session.expired") {
          await ClientPaymentRepo.settle(payment.id, { paid: false, reason: EXPIRED_REASON });
        } else if (outcomeOfSession(session) === "paid") {
          await ClientPaymentRepo.settle(payment.id, { paid: true });
        }
        break;
      }
      // A charge to a law firm's card (OrganizationChargeSvc: an AI top-up, or a per-case fee from before
      // quotation payments) that settled later, or whose direct answer never arrived. Or a client paying
      // a lawyer's quotation (QuotationPaymentSvc).
      case "payment_intent.succeeded":
      case "payment_intent.payment_failed": {
        const intent = event.data.object as Stripe.PaymentIntent;
        if (intent.metadata?.purpose === ORGANIZATION_CHARGE_PURPOSE) await OrganizationChargeSvc.applyStripeIntent(intent);
        else if (intent.metadata?.purpose === QUOTATION_PAYMENT_PURPOSE) await QuotationPaymentSvc.applyStripeIntent(intent);
        break;
      }
      // The client's bank disputing a quotation payment: its earning is held until it's decided.
      case "charge.dispute.created":
      case "charge.dispute.closed": {
        await QuotationPaymentSvc.applyStripeDispute(event.data.object as Stripe.Dispute, event.type === "charge.dispute.created");
        break;
      }
      // A refund an admin issued (ClientBillingAdminSvc.refund) that Stripe finished, or couldn't.
      // Or a refund of a law firm's charge (ClientRequestAdminSvc.refundCharge, #520).
      case "refund.updated":
      case "refund.failed": {
        const refund = event.data.object as Stripe.Refund;
        if (refund.metadata?.purpose === ORGANIZATION_REFUND_PURPOSE) await ClientRequestAdminSvc.applyStripeRefund(refund);
        else if (refund.metadata?.purpose === QUOTATION_REFUND_PURPOSE) await QuotationPaymentSvc.applyStripeRefund(refund);
        else await ClientBillingAdminSvc.applyStripeRefund(refund);
        break;
      }
      // A lawyer's withdrawal transfer taken back to the platform (WalletSvc).
      case "transfer.reversed": {
        await WalletSvc.applyTransferReversal(event.data.object as Stripe.Transfer);
        break;
      }
      default:
        break;
    }
  }

  /** Whether a message to the AI costs a chat credit on this site: not on KR (clientAiUnlimited). */
  static chargesChatCredits(tenantCode: string) {
    return !clientAiUnlimited(tenantCode);
  }

  /** Takes one credit for a message to the AI. 402 OUT_OF_CREDITS when there are none. */
  static async spendCredit(caseId: string) {
    if (!(await ClientPaymentRepo.spendCredit(caseId))) {
      throw new HttpError("You're out of chat credits for this case. Top up to keep going.", 402, "OUT_OF_CREDITS");
    }
  }

  /** Gives back the credit of a message the AI never took (it couldn't be queued). An answer that
   * fails or is stopped is refunded by IntakeChatRepo.endPendingTurn instead, in the same
   * transaction that ends the turn, so it can only happen once. */
  static async refundCredit(caseId: string) {
    await ClientPaymentRepo.addCredits(caseId, 1);
  }

  /** Takes a payment through the configured provider and stores it. The dummy (or a payment that
   * comes to nothing after a promo) settles now; Stripe returns a PENDING payment and its checkout. */
  private static async start(
    userId: string,
    p: {
      caseId: string;
      amountMinor: number;
      currency: string;
      credits: number;
      promoCode: string | null;
      description: string;
      testOutcome: TestOutcome;
      origin: string | undefined;
    },
  ): Promise<StartedPayment> {
    const provider = clientPaymentProvider();
    const row = {
      userId,
      caseId: p.caseId,
      kind: "TOP_UP" as const,
      amountMinor: p.amountMinor,
      currency: p.currency,
      credits: p.credits,
      promoCode: p.promoCode,
    };

    if (provider.mode === "immediate") {
      const result = await provider.charge({ userId, amountMinor: p.amountMinor, currency: p.currency, description: p.description, testOutcome: p.testOutcome });
      const payment = await ClientPaymentRepo.create({
        ...row,
        provider: provider.name,
        externalId: result.ok ? result.externalId : null,
        status: result.ok ? "SUCCEEDED" : "FAILED",
        failureReason: result.ok ? null : result.reason,
      });
      if (!result.ok) throw new HttpError(result.reason, 402, "PAYMENT_DECLINED");
      return { payment, checkout: null };
    }

    // Stripe won't take a zero-amount payment; nothing to charge, so it settles now.
    if (p.amountMinor === 0) {
      const payment = await ClientPaymentRepo.create({ ...row, provider: "FREE", externalId: null, status: "SUCCEEDED", failureReason: null });
      return { payment, checkout: null };
    }

    const returnUrl = `${returnOrigin(p.origin)}/payments/return`;
    // The client's site's own Stripe account once it has one, else the shared one (tenantFor).
    const stripeTenant = tenantFor(await ClientPaymentRepo.findSiteCode(userId));
    const pending = await ClientPaymentRepo.create({ ...row, provider: provider.name, externalId: null, status: "PENDING", failureReason: null, stripeTenant });
    let checkout: ClientCheckout;
    try {
      checkout = await provider.createCheckout({
        paymentId: pending.id,
        userId,
        stripeTenant,
        customerEmail: await ClientPaymentRepo.findEmail(userId),
        amountMinor: p.amountMinor,
        currency: p.currency,
        description: p.description,
        returnUrl: `${returnUrl}?paymentId=${encodeURIComponent(pending.id)}`,
      });
    } catch (err) {
      logger.error("Stripe checkout could not be created", { paymentId: pending.id, err: err instanceof Error ? err.message : String(err) });
      await ClientPaymentRepo.settle(pending.id, { paid: false, reason: "We couldn't open the payment page." });
      if (err instanceof HttpError) throw err;
      throw new HttpError("We couldn't open the payment page. Try again in a moment.", 502, "PAYMENT_PROVIDER_ERROR");
    }
    await ClientPaymentRepo.setExternalId(pending.id, checkout.externalId);
    return { payment: { ...pending, externalId: checkout.externalId }, checkout };
  }

  /** Asks Stripe where a PENDING payment's checkout stands and settles it if it has moved on. A
   * Stripe outage leaves it PENDING (the webhook still settles it later). */
  private static async settleFromStripe(payment: ClientPayment) {
    const provider = clientPaymentProvider();
    if (provider.mode !== "checkout" || payment.provider !== provider.name || !payment.externalId) return;
    try {
      const outcome = await provider.checkoutOutcome(payment.externalId, tenantFor(null, payment.stripeTenant));
      if (outcome === "paid") await ClientPaymentRepo.settle(payment.id, { paid: true });
      else if (outcome === "expired") await ClientPaymentRepo.settle(payment.id, { paid: false, reason: EXPIRED_REASON });
      else if (outcome === "failed") await ClientPaymentRepo.settle(payment.id, { paid: false, reason: FAILED_REASON });
    } catch (err) {
      logger.warn("Stripe checkout status could not be read", { paymentId: payment.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
}
