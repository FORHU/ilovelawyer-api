/** PaymentPlanStripeSyncSvc.ensureStripePrice: a tier's monthly Stripe Price is in the tier's own
 * currency, at its price. On KR that's won, which Stripe treats as zero-decimal: ₩29,000 goes to
 * Stripe as 29000, not ×100. Against the real database (one temporary, inactive tier); forhu-payment,
 * which makes the Price at Stripe, is a fake. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, after, beforeEach, afterEach } from "mocha";
import prisma from "../src/lib/prisma";
import { forhuPaymentTransport } from "../src/payments/forhu-payment";
import PaymentPlanStripeSyncSvc from "../src/services/payment-plan-stripe-sync.service";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string };

describe("Stripe price of a plan", () => {
  const suffix = crypto.randomUUID().slice(0, 8);
  const created: string[] = [];
  let calls: Call[];
  let savedTransport: typeof forhuPaymentTransport;
  /** Every made-up Stripe id is unique across the file: stripeProductId is a unique column. */
  let next = 0;
  const fakeId = (kind: string) => `${kind}_${suffix}_${++next}`;

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "");
    calls.push({ method: init.method!, path, tenant: headers["forhu-tenant"], body: init.body ? JSON.parse(init.body as string) : undefined, idempotencyKey: headers["idempotency-key"] });
    const id = path === "/products" ? fakeId("prod") : path === "/prices" ? fakeId("price") : "updated";
    return new Response(JSON.stringify({ id }), { status: 200, headers: { "content-type": "application/json" } });
  }

  const madeAt = (path: string) => calls.find((c) => c.method === "POST" && c.path === path)!;

  const tier = async (tenantCode: "KR" | "UK", priceMinor: number, currency: string) => {
    const tenant = await prisma.tenant.findUniqueOrThrow({ where: { code: tenantCode }, select: { id: true } });
    const plan = await prisma.paymentPlan.create({
      data: { tenantId: tenant.id, planType: "B2B_SUBSCRIPTION", code: `sync-${tenantCode}-${suffix}-${++next}`, name: "Sync Test", priceMinor, currency, feeUsd: 0, includedAllowanceUsd: 0, level: 99, isActive: false },
    });
    created.push(plan.id);
    return plan;
  };

  beforeEach(() => {
    calls = [];
    savedTransport = { ...forhuPaymentTransport };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
  });
  afterEach(() => {
    Object.assign(forhuPaymentTransport, savedTransport);
  });
  after(async () => {
    await prisma.paymentPlanStripePrice.deleteMany({ where: { paymentPlanId: { in: created } } });
    await prisma.paymentPlan.deleteMany({ where: { id: { in: created } } });
  });

  it("mints a KR tier's Price in won, at the won amount", async () => {
    const plan = await tier("KR", 29_000, "KRW");
    const priceId = await PaymentPlanStripeSyncSvc.ensureStripePrice(plan);

    const price = madeAt("/prices");
    expect(price.tenant).to.equal("uk");
    expect(price.body).to.include({ currency: "krw", unit_amount: 29_000 });
    expect(price.idempotencyKey).to.contain("-KRW-29000-");
    expect(await prisma.paymentPlan.findUniqueOrThrow({ where: { id: plan.id } })).to.include({ stripePriceId: priceId, stripePriceAmountMinor: 29_000 });

    // Unchanged: the same Price, no Stripe call.
    calls = [];
    expect(await PaymentPlanStripeSyncSvc.ensureStripePrice(await prisma.paymentPlan.findUniqueOrThrow({ where: { id: plan.id } }))).to.equal(priceId);
    expect(calls).to.have.length(0);
  });

  it("mints a new won Price for a tier that had a dollar one, and archives the old one", async () => {
    const plan = await tier("KR", 69_000, "KRW");
    // As the payment_plan_currency migration leaves a KR tier that had a USD Price.
    const moved = await prisma.paymentPlan.update({ where: { id: plan.id }, data: { stripeProductId: `prod_old_${suffix}`, stripePriceId: `price_usd_${suffix}`, stripePriceAmountMinor: null } });
    await PaymentPlanStripeSyncSvc.ensureStripePrice(moved);
    expect(madeAt("/prices").body).to.include({ currency: "krw", unit_amount: 69_000, product: `prod_old_${suffix}` });
    expect(calls.find((c) => c.path === `/prices/price_usd_${suffix}`)!.body).to.deep.equal({ active: false });
  });

  it("keeps a UK tier in dollars, in cents", async () => {
    const plan = await tier("UK", 2_000, "USD");
    await PaymentPlanStripeSyncSvc.ensureStripePrice(plan);
    expect(madeAt("/prices").body).to.include({ currency: "usd", unit_amount: 2_000 });
  });
});
