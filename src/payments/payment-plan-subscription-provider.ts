import Stripe from "stripe";
import { forhu, publishableKeyFor, type StripeTenant } from "./forhu-payment";
import HttpError from "../utils/http-error";

/**
 * A lawyer's plan subscription at Stripe, through forhu-payment. Every call names the Stripe account it
 * runs on (`tenant`, the subscription row's stripeTenant); the params are Stripe's own.
 */

export interface PaymentPlanCheckoutRequest {
  /** Our PaymentPlanSubscription id: Stripe hands it back on the webhook (metadata and client_reference_id). */
  subscriptionId: string;
  userId: string;
  paymentPlanId: string;
  /** The Stripe account to subscribe on (the row's stripeTenant, from tenantFor). */
  stripeTenant: StripeTenant;
  /** The tier's recurring Price on that account (PaymentPlanStripeSyncSvc.ensureStripePrice). */
  stripePriceId: string;
  customerEmail: string | null;
  /** Where Stripe sends the lawyer back, only for the few payment methods that must leave the page. */
  returnUrl: string;
}

export interface PaymentPlanCheckout {
  externalId: string;
  clientSecret: string;
  publishableKey: string;
}

/** Distinguishes this checkout's webhook events from the client app's and the account top-up's, so
 * the one StripeWebhookSvc dispatch routes each event to the right service. Also on the Stripe
 * Subscription itself (subscription_data.metadata). */
export const PAYMENT_PLAN_METADATA_KIND = "PAYMENT_PLAN_SUBSCRIPTION";

/** An abandoned checkout expires after this. Mirrors account-topup-provider.ts. */
const CHECKOUT_LIFETIME_SECONDS = 35 * 60;

const path = (template: string, id: string) => template.replace(":id", encodeURIComponent(id));
const asBody = (params: object) => params as unknown as Record<string, unknown>;

/** Opens an embedded Stripe Checkout Session that starts a lawyer's monthly subscription to one tier.
 * Stripe makes the customer from the email, takes the first month's fee now, and bills monthly
 * after that; the subscription's state comes back on the webhook (PaymentPlanBillingSvc). */
export async function createPaymentPlanCheckout(request: PaymentPlanCheckoutRequest): Promise<PaymentPlanCheckout> {
  const tenant = request.stripeTenant;
  const metadata = { kind: PAYMENT_PLAN_METADATA_KIND, subscriptionId: request.subscriptionId, userId: request.userId, paymentPlanId: request.paymentPlanId };
  const params: Stripe.Checkout.SessionCreateParams = {
    mode: "subscription",
    ui_mode: "embedded_page",
    redirect_on_completion: "if_required",
    return_url: request.returnUrl,
    client_reference_id: request.subscriptionId,
    metadata,
    subscription_data: { metadata },
    ...(request.customerEmail ? { customer_email: request.customerEmail } : {}),
    expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_LIFETIME_SECONDS,
    line_items: [{ price: request.stripePriceId, quantity: 1 }],
  };
  const session = await forhu<Stripe.Checkout.Session>("POST", "/checkout/sessions", {
    tenant,
    body: asBody(params),
    // A retried request (a network blip) reuses the session instead of opening a second one.
    idempotencyKey: `payment-plan-checkout-${request.subscriptionId}`,
  });
  if (!session.client_secret) throw new HttpError("Stripe didn't return a checkout to show", 502, "PAYMENT_PROVIDER_ERROR");
  return { externalId: session.id, clientSecret: session.client_secret, publishableKey: await publishableKeyFor(tenant) };
}

/** The checkout session, read fresh, with the subscription it started (if any) expanded. */
export async function paymentPlanCheckoutSession(sessionId: string, tenant: StripeTenant): Promise<Stripe.Checkout.Session> {
  return forhu<Stripe.Checkout.Session>("GET", path("/checkout/sessions/:id", sessionId), { tenant, query: { expand: ["subscription"] } });
}

/** Closes an open checkout so it can't be paid any more — when the lawyer starts one for another tier. */
export async function expirePaymentPlanCheckout(sessionId: string, tenant: StripeTenant): Promise<void> {
  await forhu("POST", path("/checkout/sessions/:id/expire", sessionId), { tenant, body: {} });
}

export async function retrievePaymentPlanSubscription(subscriptionId: string, tenant: StripeTenant): Promise<Stripe.Subscription> {
  return forhu<Stripe.Subscription>("GET", path("/subscriptions/:id", subscriptionId), { tenant });
}

/** What moving a subscription's one item onto `stripePriceId` right now would charge (the prorated
 * difference for the rest of the period), in the smallest currency unit, without changing anything. */
export async function previewPaymentPlanUpgrade(
  subscription: Stripe.Subscription,
  stripePriceId: string,
  tenant: StripeTenant,
): Promise<{ amountDueMinor: number; currency: string }> {
  const params: Stripe.InvoiceCreatePreviewParams = {
    subscription: subscription.id,
    subscription_details: { items: [{ id: subscription.items.data[0].id, price: stripePriceId }], proration_behavior: "always_invoice" },
  };
  const invoice = await forhu<Stripe.Invoice>("POST", "/invoices/create-preview", { tenant, body: asBody(params) });
  return { amountDueMinor: invoice.amount_due, currency: invoice.currency };
}

/** Moves a subscription onto a higher tier's Price now and charges the prorated difference to the
 * card on file in the same request: a declined card (or one that needs the cardholder) fails the
 * request with 402 PAYMENT_DECLINED and changes nothing (payment_behavior: error_if_incomplete). */
export async function upgradePaymentPlanSubscription(
  subscription: Stripe.Subscription,
  stripePriceId: string,
  idempotencyKey: string,
  tenant: StripeTenant,
): Promise<Stripe.Subscription> {
  const params: Stripe.SubscriptionUpdateParams = {
    items: [{ id: subscription.items.data[0].id, price: stripePriceId }],
    proration_behavior: "always_invoice",
    payment_behavior: "error_if_incomplete",
  };
  try {
    return await forhu<Stripe.Subscription>("POST", path("/subscriptions/:id", subscription.id), { tenant, body: asBody(params), idempotencyKey });
  } catch (err) {
    // forhu-payment hands Stripe's card errors back as Stripe's own StripeCardError.
    if (err instanceof Stripe.errors.StripeCardError) {
      throw new HttpError("Your card was declined, so your plan wasn't changed. Nothing was charged.", 402, "PAYMENT_DECLINED");
    }
    throw err;
  }
}

/** Moves a subscription onto a lower tier's Price at the end of the period already paid for, with no
 * refund: a Subscription Schedule whose current phase keeps today's Price until then and whose next
 * one bills the new Price, released afterwards so the subscription simply carries on. Reuses the
 * subscription's schedule when it already has one (a downgrade chosen again). Returns its id. */
export async function schedulePaymentPlanDowngrade(subscription: Stripe.Subscription, stripePriceId: string, tenant: StripeTenant): Promise<string> {
  const existing = typeof subscription.schedule === "string" ? subscription.schedule : subscription.schedule?.id;
  const item = subscription.items.data[0];
  const update: Stripe.SubscriptionScheduleUpdateParams = {
    end_behavior: "release",
    phases: [
      { items: [{ price: item.price.id, quantity: 1 }], start_date: item.current_period_start, end_date: item.current_period_end, proration_behavior: "none" },
      { items: [{ price: stripePriceId, quantity: 1 }], duration: { interval: "month", interval_count: 1 }, proration_behavior: "none" },
    ],
  };
  const schedule = existing
    ? await forhu<Stripe.SubscriptionSchedule>("GET", path("/subscription-schedules/:id", existing), { tenant })
    : await forhu<Stripe.SubscriptionSchedule>("POST", "/subscription-schedules", { tenant, body: { from_subscription: subscription.id } });
  await forhu("POST", path("/subscription-schedules/:id", schedule.id), { tenant, body: asBody(update) });
  return schedule.id;
}

/** Drops a scheduled downgrade: the subscription stays on the Price it has now. */
export async function releasePaymentPlanSchedule(scheduleId: string, tenant: StripeTenant): Promise<void> {
  await forhu("POST", path("/subscription-schedules/:id/release", scheduleId), { tenant, body: {} });
}
