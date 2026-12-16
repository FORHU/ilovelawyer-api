import type Stripe from "stripe";
import { forhu, type StripeTenant } from "./forhu-payment";

/**
 * Reading where a client app Stripe Checkout stands. Clients can't buy anything now (cases are free
 * and credit top-ups were withdrawn), so nothing here opens a checkout: ClientBillingSvc only asks
 * Stripe about a payment still PENDING from before (ClientPayment.provider STRIPE), on the account
 * it was taken on (ClientPayment.stripeTenant). The lawyer's checkouts read their sessions with
 * outcomeOfSession too.
 */

/** Where a checkout stands at Stripe. */
export type CheckoutOutcome = "paid" | "open" | "expired" | "failed";

/** A Checkout Session's state as one of ours. "complete" but unpaid is an asynchronous method (a
 * bank debit) still clearing: it stays open until Stripe sends async_payment_succeeded/failed. */
export function outcomeOfSession(session: { status: string | null; payment_status: string }): CheckoutOutcome {
  if (session.status === "expired") return "expired";
  if (session.status === "complete") return session.payment_status === "paid" || session.payment_status === "no_payment_required" ? "paid" : "open";
  return "open";
}

/** Where one of the client's Stripe checkouts stands. */
export async function clientCheckoutOutcome(externalId: string, tenant: StripeTenant): Promise<CheckoutOutcome> {
  return outcomeOfSession(await forhu<Stripe.Checkout.Session>("GET", `/checkout/sessions/${encodeURIComponent(externalId)}`, { tenant }));
}
