import type Stripe from "stripe";
import type { PaymentPlan } from "@prisma/client";
import prisma from "../lib/prisma";
import { forhu, SHARED_STRIPE_TENANT, type StripeTenant } from "../payments/forhu-payment";
import logger from "../utils/logger";
import { planPrice } from "../constants/payment-plan.constants";

/** The catalogue calls, on one Stripe account, through forhu-payment. */
async function createProduct(tenant: StripeTenant, params: Stripe.ProductCreateParams, idempotencyKey: string): Promise<string> {
  return (await forhu<Stripe.Product>("POST", "/products", { tenant, body: params as unknown as Record<string, unknown>, idempotencyKey })).id;
}

async function createPrice(tenant: StripeTenant, params: Stripe.PriceCreateParams, idempotencyKey: string): Promise<string> {
  return (await forhu<Stripe.Price>("POST", "/prices", { tenant, body: params as unknown as Record<string, unknown>, idempotencyKey })).id;
}

/** Archiving the old Price is tidying, not required: a failure is logged and the new Price stands. */
async function archivePrice(tenant: StripeTenant, priceId: string, paymentPlanId: string): Promise<void> {
  try {
    await forhu("POST", `/prices/${encodeURIComponent(priceId)}`, { tenant, body: { active: false } });
  } catch (err) {
    logger.warn("Couldn't archive a tier's old Stripe Price", { paymentPlanId, priceId, tenant, err: err instanceof Error ? err.message : String(err) });
  }
}

function productParams(plan: PaymentPlan, tenant: StripeTenant): Stripe.ProductCreateParams {
  return { name: `ilovelawyer ${plan.name}`, metadata: { paymentPlanId: plan.id, tenantId: plan.tenantId, code: plan.code, stripeTenant: tenant } };
}

function priceParams(plan: PaymentPlan, productId: string, currency: string, amountMinor: number): Stripe.PriceCreateParams {
  return { product: productId, currency: currency.toLowerCase(), unit_amount: amountMinor, recurring: { interval: "month" }, metadata: { paymentPlanId: plan.id } };
}

/**
 * Keeps a tier's Stripe Product and monthly Price in step with its price (priceMinor in its
 * currency: USD, or KRW on KR, which Stripe treats as zero-decimal, so whole won go to Stripe as
 * they are). Run lazily, when a checkout or tier change needs the Price — never on an admin save — so
 * a Stripe outage never blocks an admin edit and a server without Stripe keys never calls it.
 *
 * A fee change mints a new Price and archives the old one. Existing subscribers stay on the Price
 * they signed up at: an admin's fee edit only reaches new checkouts. (includedAllowanceUsd and
 * caseLimit aren't in Stripe at all; they're read live and apply to everyone at once.)
 *
 * A Price only works on the Stripe account that made it, so a tier has one per account it's sold on:
 * the shared account's ("uk") on PaymentPlan itself, and a site's own account's ("kr", "ph") in
 * PaymentPlanStripePrice. Once KR has its own account, a new KR subscriber uses the tier's KR Price,
 * and a KR lawyer who subscribed on the shared account before changes tier with its shared Price.
 */
export default class PaymentPlanStripeSyncSvc {
  /** The Price id a checkout or tier change for this tier should use on `tenant`'s Stripe account. */
  static async ensureStripePrice(plan: PaymentPlan, tenant: StripeTenant = SHARED_STRIPE_TENANT): Promise<string> {
    return tenant === SHARED_STRIPE_TENANT ? ensureSharedPrice(plan) : ensureOwnAccountPrice(plan, tenant);
  }
}

async function ensureSharedPrice(plan: PaymentPlan): Promise<string> {
  const tenant = SHARED_STRIPE_TENANT;
  const { amountMinor, currency } = planPrice(plan);
  // A currency change (the payment_plan_currency migration, PaymentPlanSvc.changeCurrency) clears
  // stripePriceAmountMinor, so a Price in the old currency never matches here.
  if (plan.stripePriceId && plan.stripePriceAmountMinor === amountMinor) return plan.stripePriceId;

  const productId = plan.stripeProductId ?? (await createProduct(tenant, productParams(plan, tenant), `payment-plan-product-${plan.id}`));
  // The previous Price is in the key: a fee changed back to an earlier amount gets a fresh Price,
  // not the archived one Stripe would otherwise hand back for the same key.
  const priceId = await createPrice(
    tenant,
    priceParams(plan, productId, currency, amountMinor),
    `payment-plan-price-${plan.id}-${currency}-${amountMinor}-${plan.stripePriceId ?? "first"}`,
  );
  if (plan.stripePriceId) await archivePrice(tenant, plan.stripePriceId, plan.id);
  await prisma.paymentPlan.update({ where: { id: plan.id }, data: { stripeProductId: productId, stripePriceId: priceId, stripePriceAmountMinor: amountMinor } });
  return priceId;
}

async function ensureOwnAccountPrice(plan: PaymentPlan, tenant: StripeTenant): Promise<string> {
  const { amountMinor, currency } = planPrice(plan);
  const where = { paymentPlanId_stripeTenant: { paymentPlanId: plan.id, stripeTenant: tenant } };
  const current = await prisma.paymentPlanStripePrice.findUnique({ where });
  if (current && current.amountMinor === amountMinor && current.currency === currency) return current.stripePriceId;

  const productId = current?.stripeProductId ?? (await createProduct(tenant, productParams(plan, tenant), `payment-plan-product-${plan.id}-${tenant}`));
  const priceId = await createPrice(
    tenant,
    priceParams(plan, productId, currency, amountMinor),
    `payment-plan-price-${plan.id}-${tenant}-${currency}-${amountMinor}-${current?.stripePriceId ?? "first"}`,
  );
  if (current) await archivePrice(tenant, current.stripePriceId, plan.id);
  await prisma.paymentPlanStripePrice.upsert({
    where,
    create: { paymentPlanId: plan.id, stripeTenant: tenant, stripeProductId: productId, stripePriceId: priceId, amountMinor, currency },
    update: { stripeProductId: productId, stripePriceId: priceId, amountMinor, currency },
  });
  return priceId;
}
