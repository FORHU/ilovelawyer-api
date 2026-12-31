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
import { clientCheckoutOutcome, outcomeOfSession } from "../payments/client-payment-provider";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { CLIENT_URL, USER_APP_URL } from "../config";

const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });

const EXPIRED_REASON = "The payment page expired before you paid. Nothing was charged.";
const FAILED_REASON = "Your payment didn't go through. Nothing was charged.";

/** The app origin Stripe should send a payer back to (a lawyer's account top-up or plan checkout):
 * the caller's own when it's a known app origin (USER_APP_URL, or CLIENT_URL, which CORS already checked it against), else the first
 * USER_APP_URL. */
export function returnOrigin(requestOrigin: string | undefined): string {
  const origin = requestOrigin?.replace(/\/$/, "");
  if (origin && (USER_APP_URL.includes(origin) || CLIENT_URL.includes(origin))) return origin;
  if (USER_APP_URL[0]) return USER_APP_URL[0];
  throw new HttpError("USER_APP_URL isn't set, so there's nowhere to come back to after paying", 500, "USER_APP_URL_MISSING");
}

/**
 * The client app's past payments. Clients don't pay for anything in the app: cases and their AI chat
 * are free, with no chat credits. CASE and TOP_UP ClientPayment rows are history from when clients
 * paid, kept as financial records (refunds, account closure, retention).
 *
 * A payment still PENDING from before top-ups were withdrawn settles on Stripe's webhook
 * (handleStripeEvent) or when the app asks (paymentStatus), whichever comes first.
 */
export default class ClientBillingSvc {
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

  /** Asks Stripe where a PENDING payment's checkout stands and settles it if it has moved on. A
   * Stripe outage leaves it PENDING (the webhook still settles it later). */
  private static async settleFromStripe(payment: ClientPayment) {
    if (payment.provider !== "STRIPE" || !payment.externalId) return;
    try {
      const outcome = await clientCheckoutOutcome(payment.externalId, tenantFor(null, payment.stripeTenant));
      if (outcome === "paid") await ClientPaymentRepo.settle(payment.id, { paid: true });
      else if (outcome === "expired") await ClientPaymentRepo.settle(payment.id, { paid: false, reason: EXPIRED_REASON });
      else if (outcome === "failed") await ClientPaymentRepo.settle(payment.id, { paid: false, reason: FAILED_REASON });
    } catch (err) {
      logger.warn("Stripe checkout status could not be read", { paymentId: payment.id, err: err instanceof Error ? err.message : String(err) });
    }
  }
}
