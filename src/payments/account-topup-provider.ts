import type Stripe from "stripe";
import { forhu, publishableKeyFor, type StripeTenant } from "./forhu-payment";
import { outcomeOfSession, type CheckoutOutcome } from "./client-payment-provider";
import HttpError from "../utils/http-error";

export interface AccountTopUpCheckoutRequest {
  /** Our AccountAiTopUp id: Stripe hands it back on the webhook (metadata and client_reference_id). */
  topUpId: string;
  userId: string;
  /** The Stripe account to charge on (the row's stripeTenant, from tenantFor). */
  stripeTenant: StripeTenant;
  /** The full charge (top-up plus fee) in `currency`'s smallest unit: cents, or whole won on KR, which
   * Stripe treats as zero-decimal, so it's Stripe's unit_amount as it is. */
  currency: string;
  totalChargedMinor: number;
  customerEmail: string | null;
  /** Where Stripe sends the lawyer back, only for the few payment methods that must leave the page. */
  returnUrl: string;
}

export interface AccountTopUpCheckout {
  externalId: string;
  clientSecret: string;
  publishableKey: string;
}

/** Distinguishes this checkout's webhook events from ClientBillingSvc's, so the one
 * StripeWebhookSvc dispatch can route each event to the right service. */
export const ACCOUNT_TOPUP_METADATA_KIND = "ACCOUNT_TOPUP";

/** An abandoned checkout expires (and the top-up fails) after this. Stripe's minimum is 30 minutes
 * from when it receives the request, so this leaves a margin for the request's own travel time. */
const CHECKOUT_LIFETIME_SECONDS = 35 * 60;

function retrieveSession(externalId: string, tenant: StripeTenant): Promise<Stripe.Checkout.Session> {
  return forhu<Stripe.Checkout.Session>("GET", `/checkout/sessions/${encodeURIComponent(externalId)}`, { tenant });
}

/** Opens a Stripe Checkout Session for a lawyer's self-serve account AI top-up — embedded, like the
 * client app's payment flow, so the page never navigates away — on the row's Stripe account, through
 * forhu-payment. Its own provider, apart from ClientBillingSvc's: different metadata shape, no
 * promo/credits concepts. */
export async function createAccountTopUpCheckout(request: AccountTopUpCheckoutRequest): Promise<AccountTopUpCheckout> {
  const tenant = request.stripeTenant;
  const metadata = { kind: ACCOUNT_TOPUP_METADATA_KIND, topUpId: request.topUpId, userId: request.userId };
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "payment",
    ui_mode: "embedded_page",
    redirect_on_completion: "if_required",
    return_url: request.returnUrl,
    client_reference_id: request.topUpId,
    metadata,
    payment_intent_data: { metadata },
    ...(request.customerEmail ? { customer_email: request.customerEmail } : {}),
    expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS,
    line_items: [
      {
        quantity: 1,
        price_data: {
          currency: request.currency.toLowerCase(),
          unit_amount: request.totalChargedMinor,
          product_data: { name: "ilovelawyer account AI top-up" },
        },
      },
    ],
  };
  const session = await forhu<Stripe.Checkout.Session>("POST", "/checkout/sessions", {
    tenant,
    body: params as unknown as Record<string, unknown>,
    // A retried request (a network blip) reuses the session instead of opening a second one.
    idempotencyKey: `account-topup-${request.topUpId}`,
  });
  if (!session.client_secret) throw new HttpError("Stripe didn't return a checkout to show", 502, "PAYMENT_PROVIDER_ERROR");
  // The key of the account the session was made on: another account's key won't open it.
  return { externalId: session.id, clientSecret: session.client_secret, publishableKey: await publishableKeyFor(tenant) };
}

export async function accountTopUpCheckoutOutcome(externalId: string, tenant: StripeTenant): Promise<CheckoutOutcome> {
  return outcomeOfSession(await retrieveSession(externalId, tenant));
}

/** A checkout the lawyer can still pay, to show again instead of opening a second one; null once it
 * is paid, expired or unreadable. */
export async function reopenAccountTopUpCheckout(externalId: string, tenant: StripeTenant): Promise<AccountTopUpCheckout | null> {
  const session = await retrieveSession(externalId, tenant);
  if (outcomeOfSession(session) !== "open" || !session.client_secret) return null;
  return { externalId: session.id, clientSecret: session.client_secret, publishableKey: await publishableKeyFor(tenant) };
}
