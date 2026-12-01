import crypto from "crypto";
import Stripe from "stripe";
import { LAWYER_PAYMENT_PROVIDER } from "../config";
import { forhu, type StripeTenant } from "./forhu-payment";
import { refundResultOf, type ClientRefundResult } from "./client-refunds";

/**
 * Saves an organization's card on file (OrganizationCardSvc). Two providers, chosen by
 * LAWYER_PAYMENT_PROVIDER:
 *
 *  - DUMMY ("immediate"): saves a test card on the spot, with no page to visit. The default, for
 *    local and dev.
 *  - STRIPE ("hosted"): a Stripe Checkout Session in setup mode. The lawyer types the card into
 *    Stripe's own page, so no card data reaches this API; the card is read back from Stripe once the
 *    session completes (the webhook, or the app coming back to its returnUrl).
 *
 * Charges (OrganizationChargeSvc: the per-case fee, #513) go through the provider the card was saved
 * with: a DUMMY test card is never charged for real, even on a server since switched to Stripe.
 *
 * A Stripe customer and its cards exist on one Stripe account only, so every Stripe call, through
 * forhu-payment, names the account the payer's customer is on (`stripeTenant`, kept on
 * OrganizationBilling / UserBilling).
 */
export interface SavedCard {
  customerId: string | null;
  paymentMethodId: string;
  brand: string | null;
  last4: string | null;
  expMonth: number | null;
  expYear: number | null;
}

export interface CardSetupRequest {
  /** The firm the card is for; null for a solo lawyer's own card (docs/adr/0022), who is `userId`. */
  organizationId: string | null;
  /** The name the Stripe customer is made with: the firm's, or the solo lawyer's. */
  organizationName: string;
  /** The payer's Stripe customer, null on its first setup. */
  customerId: string | null;
  /** The Stripe account the setup runs on: the customer's, or for a first setup the payer's site's. */
  stripeTenant: StripeTenant;
  email: string | null;
  userId: string;
  successUrl: string;
  cancelUrl: string;
}

/** A Checkout Session's card, once it has completed, with who started it. */
export interface CompletedCardSetup {
  sessionId: string;
  /** The firm the card is for, or null for a solo lawyer's own card (then `lawyerId`). */
  organizationId: string | null;
  lawyerId?: string | null;
  userId: string | null;
  card: SavedCard;
}

/** One attempt at charging the card on file, off-session (the lawyer isn't there to confirm it). */
export interface CardChargeRequest {
  /** Our OrganizationCharge id and attempt number: together the idempotency key, so a network retry
   * of this attempt can't charge twice. */
  chargeId: string;
  attempt: number;
  customerId: string | null;
  paymentMethodId: string;
  /** The Stripe account the card is on (the payer's billing row). */
  stripeTenant: StripeTenant;
  amountMinor: number;
  currency: string;
  description: string;
  metadata: Record<string, string>;
}

export interface CardChargeResult {
  /** PENDING: the provider is still working on it (a bank that settles later); its webhook ends it. */
  status: "SUCCEEDED" | "PENDING" | "FAILED";
  paymentIntentId: string | null;
  receiptUrl: string | null;
  failureReason: string | null;
}

export interface ImmediateOrganizationCardProvider {
  readonly name: "DUMMY";
  readonly mode: "immediate";
  testCard(): SavedCard;
  charge(request: CardChargeRequest): Promise<CardChargeResult>;
}

export interface HostedOrganizationCardProvider {
  readonly name: "STRIPE";
  readonly mode: "hosted";
  /** Makes the organization's customer when it has none. Returns Stripe's page to send the user to. */
  startSetup(request: CardSetupRequest): Promise<{ url: string; customerId: string; sessionId: string }>;
  /** Null while the session hasn't completed, or when it isn't one of ours. */
  completedSetup(sessionId: string, tenant: StripeTenant): Promise<CompletedCardSetup | null>;
  /** Makes the card the customer's default and removes the one it replaces. */
  makeDefault(customerId: string, paymentMethodId: string, replaced: string | null, tenant: StripeTenant): Promise<void>;
  charge(request: CardChargeRequest): Promise<CardChargeResult>;
  /** Where one of our payments stands now, read fresh (webhook events can arrive out of order). */
  chargeStatus(paymentIntentId: string, tenant: StripeTenant): Promise<CardChargeResult>;
  /** Gives back some or all of a charge (#520). A test card's charge took no money, so only Stripe
   * refunds. */
  refund(request: ChargeRefundRequest): Promise<ClientRefundResult>;
}

export interface ChargeRefundRequest {
  /** Our OrganizationChargeRefund id: the idempotency key, and handed back on the refund webhooks. */
  refundId: string;
  chargeId: string;
  paymentIntentId: string;
  /** The Stripe account the charge was made on (OrganizationCharge.stripeTenant). */
  stripeTenant: StripeTenant;
  amountMinor: number;
}

export type OrganizationCardProvider = ImmediateOrganizationCardProvider | HostedOrganizationCardProvider;

/** metadata.purpose on our setup sessions, which tells the shared webhook they're a card setup. */
export const ORGANIZATION_CARD_PURPOSE = "organization_card";
/** metadata.purpose on our charges' PaymentIntents, which tells the shared webhook to settle one. */
export const ORGANIZATION_CHARGE_PURPOSE = "organization_charge";
/** metadata.purpose on refunds of those charges, which tells refund.updated whose refund it is. */
export const ORGANIZATION_REFUND_PURPOSE = "organization_refund";

const asBody = (params: object) => params as unknown as Record<string, unknown>;

const NEEDS_AUTHENTICATION = "The bank wants the cardholder to approve this payment, which can't be done off-session. Add the card again (or another one) and retry.";

/** A PaymentIntent as one of our charge results. requires_action means the bank wants the
 * cardholder present (3-D Secure), which an off-session charge can't do: it's a failure the lawyer
 * fixes by adding the card again. */
export function chargeResultOf(intent: Pick<Stripe.PaymentIntent, "id" | "status" | "last_payment_error" | "latest_charge">): CardChargeResult {
  const receiptUrl = intent.latest_charge && typeof intent.latest_charge !== "string" ? (intent.latest_charge.receipt_url ?? null) : null;
  if (intent.status === "succeeded") return { status: "SUCCEEDED", paymentIntentId: intent.id, receiptUrl, failureReason: null };
  if (intent.status === "processing") return { status: "PENDING", paymentIntentId: intent.id, receiptUrl: null, failureReason: null };
  const failureReason = intent.status === "requires_action" ? NEEDS_AUTHENTICATION : (intent.last_payment_error?.message ?? "The card was declined.");
  return { status: "FAILED", paymentIntentId: intent.id, receiptUrl: null, failureReason };
}

export const dummyOrganizationCardProvider: ImmediateOrganizationCardProvider = {
  name: "DUMMY",
  mode: "immediate",
  testCard: () => ({
    customerId: null,
    paymentMethodId: `dummy_pm_${crypto.randomUUID()}`,
    brand: "visa",
    last4: "4242",
    expMonth: 12,
    expYear: new Date().getUTCFullYear() + 3,
  }),
  // A test card takes no money: every charge goes through at once.
  async charge(request) {
    return { status: "SUCCEEDED", paymentIntentId: `dummy_pi_${request.chargeId}_${request.attempt}`, receiptUrl: null, failureReason: null };
  },
};

export const stripeOrganizationCardProvider: HostedOrganizationCardProvider = {
  name: "STRIPE",
  mode: "hosted",
  async startSetup(request) {
    const tenant = request.stripeTenant;
    // Whose card it is: a firm's, or a solo lawyer's own (no organization).
    const payer: Record<string, string> = request.organizationId ? { organizationId: request.organizationId } : { lawyerId: request.userId };
    const metadata = { purpose: ORGANIZATION_CARD_PURPOSE, ...payer, userId: request.userId };
    let customerId = request.customerId;
    if (!customerId) {
      const params: Stripe.CustomerCreateParams = { name: request.organizationName, ...(request.email ? { email: request.email } : {}), metadata: payer };
      // Two admins starting a first setup at once get the same customer.
      const idempotencyKey = request.organizationId ? `organization-customer-${request.organizationId}` : `lawyer-customer-${request.userId}`;
      const customer = await forhu<Stripe.Customer>("POST", "/customers", { tenant, body: asBody(params), idempotencyKey });
      customerId = customer.id;
    }
    const params: Stripe.Checkout.SessionCreateParams = {
      mode: "setup",
      customer: customerId,
      payment_method_types: ["card"],
      success_url: request.successUrl,
      cancel_url: request.cancelUrl,
      metadata,
      setup_intent_data: { metadata },
    };
    const session = await forhu<Stripe.Checkout.Session>("POST", "/checkout/sessions", { tenant, body: asBody(params) });
    if (!session.url) throw new Error("Stripe didn't return a page for the card setup");
    return { url: session.url, customerId, sessionId: session.id };
  },
  async completedSetup(sessionId, tenant) {
    const expand = ["setup_intent.payment_method"];
    const session = await forhu<Stripe.Checkout.Session>("GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`, { tenant, query: { expand } });
    const meta = session.metadata;
    if (session.mode !== "setup" || meta?.purpose !== ORGANIZATION_CARD_PURPOSE || !(meta.organizationId || meta.lawyerId)) return null;
    if (session.status !== "complete") return null;
    const intent = session.setup_intent as Stripe.SetupIntent | null;
    if (!intent || intent.status !== "succeeded" || !intent.payment_method) return null;
    const method = intent.payment_method as Stripe.PaymentMethod;
    return {
      sessionId,
      organizationId: meta.organizationId || null,
      lawyerId: meta.organizationId ? null : meta.lawyerId,
      userId: meta.userId || null,
      card: {
        customerId: typeof session.customer === "string" ? session.customer : (session.customer?.id ?? null),
        paymentMethodId: method.id,
        brand: method.card?.brand ?? null,
        last4: method.card?.last4 ?? null,
        expMonth: method.card?.exp_month ?? null,
        expYear: method.card?.exp_year ?? null,
      },
    };
  },
  async makeDefault(customerId, paymentMethodId, replaced, tenant) {
    const update: Stripe.CustomerUpdateParams = { invoice_settings: { default_payment_method: paymentMethodId } };
    const detach = replaced && replaced !== paymentMethodId ? replaced : null;
    await forhu("POST", `/customers/${encodeURIComponent(customerId)}`, { tenant, body: asBody(update) });
    if (detach) await forhu("POST", `/payment-methods/${encodeURIComponent(detach)}/detach`, { tenant, body: {} });
  },
  async charge(request) {
    const tenant = request.stripeTenant;
    const params: Stripe.PaymentIntentCreateParams = {
      amount: request.amountMinor,
      currency: request.currency.toLowerCase(),
      ...(request.customerId ? { customer: request.customerId } : {}),
      payment_method: request.paymentMethodId,
      off_session: true,
      confirm: true,
      description: request.description,
      metadata: { ...request.metadata, purpose: ORGANIZATION_CHARGE_PURPOSE, chargeId: request.chargeId },
      expand: ["latest_charge"],
    };
    const idempotencyKey = `organization-charge-${request.chargeId}-${request.attempt}`;
    try {
      const intent = await forhu<Stripe.PaymentIntent>("POST", "/payment-intents", { tenant, body: asBody(params), idempotencyKey });
      return chargeResultOf(intent);
    } catch (err) {
      // A decline (or a card that needs the cardholder) comes back as an error carrying the intent;
      // forhu-payment hands it back as the same StripeCardError, with the intent's id.
      if (err instanceof Stripe.errors.StripeCardError) {
        const intent = err.payment_intent;
        const needsAction = err.code === "authentication_required";
        return {
          status: "FAILED",
          paymentIntentId: intent?.id ?? null,
          receiptUrl: null,
          failureReason: needsAction ? NEEDS_AUTHENTICATION : err.message,
        };
      }
      throw err;
    }
  },
  async chargeStatus(paymentIntentId, tenant) {
    const expand = ["latest_charge"];
    const intent = await forhu<Stripe.PaymentIntent>("GET", `/payment-intents/${encodeURIComponent(paymentIntentId)}`, { tenant, query: { expand } });
    return chargeResultOf(intent);
  },
  async refund(request) {
    const tenant = request.stripeTenant;
    const params: Stripe.RefundCreateParams = {
      payment_intent: request.paymentIntentId,
      amount: request.amountMinor,
      metadata: { purpose: ORGANIZATION_REFUND_PURPOSE, refundId: request.refundId, chargeId: request.chargeId },
    };
    // A retried request (a network blip) can't refund twice.
    const idempotencyKey = `organization-refund-${request.refundId}`;
    const refund = await forhu<Stripe.Refund>("POST", "/refunds", { tenant, body: asBody(params), idempotencyKey });
    return refundResultOf(refund);
  },
};

let override: OrganizationCardProvider | null = null;

export function organizationCardProvider(): OrganizationCardProvider {
  if (override) return override;
  return LAWYER_PAYMENT_PROVIDER === "stripe" ? stripeOrganizationCardProvider : dummyOrganizationCardProvider;
}

/** The provider a saved card belongs to (OrganizationBilling.provider), for charging it. A test's
 * override stands in for the provider of the same name. */
export function organizationCardProviderNamed(name: string): OrganizationCardProvider {
  if (override && override.name === name) return override;
  return name === "STRIPE" ? stripeOrganizationCardProvider : dummyOrganizationCardProvider;
}

/** Tests only; null goes back to the configured provider. */
export function setOrganizationCardProvider(next: OrganizationCardProvider | null): void {
  override = next;
}
