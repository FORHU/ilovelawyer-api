/** A lawyer's plan through forhu-payment (step 5 of the move). Once KR has its own Stripe account, a
 * new KR subscriber subscribes there, on the tier's KR Price; a KR lawyer who subscribed on the shared
 * account before keeps changing tier there, on its shared Price; and every later call (status, plan
 * changes, schedules, renewals) goes back to the account the subscription lives on. Against the real
 * database; forhu-payment is a fake that keeps each account's objects apart, so asking the wrong
 * account fails as Stripe would. The KR tiers' Stripe columns are put back as they were. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import type Stripe from "stripe";
import type { PaymentPlan } from "@prisma/client";
import prisma from "../src/lib/prisma";
import PaymentPlanBillingSvc from "../src/services/payment-plan-billing.service";
import PaymentPlanStripeSyncSvc from "../src/services/payment-plan-stripe-sync.service";
import { clearForhuPaymentCache, forhuPaymentRouting, forhuPaymentTransport } from "../src/payments/forhu-payment";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string };

describe("Lawyer plans through forhu-payment", function () {
  this.timeout(20_000);
  const newKrLawyer = crypto.randomUUID();
  const oldKrLawyer = crypto.randomUUID();
  let kr: string;
  let standard: PaymentPlan;
  let pro: PaymentPlan;
  let savedPlans: Pick<PaymentPlan, "id" | "stripeProductId" | "stripePriceId" | "stripePriceAmountMinor">[];
  let savedTransport: typeof forhuPaymentTransport;
  let savedRouting: typeof forhuPaymentRouting;
  let calls: Call[];
  let counter: number;
  /** Stripe objects per account: "<tenant>:<id>" -> object. */
  let objects: Map<string, any>;

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  const missing = () => json(404, { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "No such object", stripe_code: "resource_missing" } });

  function subscription(id: string, priceId: string, productId = "prod_x") {
    const now = Math.floor(Date.now() / 1000);
    return {
      id,
      object: "subscription",
      status: "active",
      cancel_at_period_end: false,
      schedule: null,
      latest_invoice: "in_1",
      items: { data: [{ id: `si_${id}`, price: { id: priceId, product: productId }, current_period_start: now, current_period_end: now + 30 * 86_400 }] },
    };
  }

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const full = url.replace("http://forhu.test/v1", "");
    const path = full.split("?")[0];
    const tenant = headers["forhu-tenant"];
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const method = init.method!;
    calls.push({ method, path, tenant, body, idempotencyKey: headers["idempotency-key"] });
    const key = (id: string) => `${tenant}:${decodeURIComponent(id)}`;
    const m = (re: RegExp) => re.exec(path);

    if (path === "/me") {
      return json(200, { tenants: [{ code: "kr", stripe_publishable_key: "pk_test_kr" }, { code: "uk", stripe_publishable_key: "pk_test_uk" }] });
    }
    if (method === "POST" && path === "/products") return json(200, { id: `prod_${tenant}_${++counter}`, object: "product" });
    if (method === "POST" && path === "/prices") return json(200, { id: `price_${tenant}_${++counter}`, object: "price", ...body });
    if (method === "POST" && m(/^\/prices\/[^/]+$/)) return json(200, { object: "price", active: false });
    if (method === "POST" && path === "/checkout/sessions") {
      const id = `cs_${tenant}_${++counter}`;
      objects.set(key(id), { id, object: "checkout.session", status: "open", payment_status: "unpaid", client_secret: `${id}_secret`, subscription: null });
      return json(200, objects.get(key(id)));
    }
    let hit = m(/^\/checkout\/sessions\/([^/]+)$/);
    if (method === "GET" && hit) return objects.has(key(hit[1])) ? json(200, objects.get(key(hit[1]))) : missing();
    hit = m(/^\/subscriptions\/([^/]+)$/);
    if (hit) {
      const sub = objects.get(key(hit[1]));
      if (!sub) return missing();
      if (method === "POST") sub.items.data[0].price = { id: body.items[0].price, product: "prod_x" };
      return json(200, sub);
    }
    if (method === "POST" && path === "/invoices/create-preview") return json(200, { object: "invoice", amount_due: 40_000, currency: "krw" });
    if (method === "POST" && path === "/subscription-schedules") return json(200, { id: `sub_sched_${tenant}_${++counter}`, object: "subscription_schedule" });
    if (method === "POST" && m(/^\/subscription-schedules\/[^/]+(\/release)?$/)) return json(200, { object: "subscription_schedule" });
    return json(404, { error: { code: "NOT_FOUND", message: `fake forhu-payment has no ${method} ${path}` } });
  }

  async function liveRow(userId: string, plan: PaymentPlan, stripeTenant: string, stripeSubscriptionId: string, priceId: string) {
    objects.set(`${stripeTenant}:${stripeSubscriptionId}`, subscription(stripeSubscriptionId, priceId));
    return prisma.paymentPlanSubscription.create({
      data: {
        userId,
        paymentPlanId: plan.id,
        provider: "STRIPE",
        status: "ACTIVE",
        stripeTenant,
        stripeSubscriptionId,
        stripePriceId: priceId,
        currentPeriodStart: new Date(),
        currentPeriodEnd: new Date(Date.now() + 30 * 86_400_000),
      },
    });
  }

  const tierPlan = (code: string) =>
    prisma.paymentPlan.findUniqueOrThrow({ where: { tenantId_planType_code: { tenantId: kr, planType: "B2B_SUBSCRIPTION", code } } });

  before(async () => {
    kr = (await prisma.tenant.findUniqueOrThrow({ where: { code: "KR" }, select: { id: true } })).id;
    savedPlans = await prisma.paymentPlan.findMany({
      where: { tenantId: kr, planType: "B2B_SUBSCRIPTION" },
      select: { id: true, stripeProductId: true, stripePriceId: true, stripePriceAmountMinor: true },
    });
    const start = await tierPlan("standard");
    await prisma.user.createMany({
      data: [newKrLawyer, oldKrLawyer].map((id) => ({
        id,
        email: `forhu-plan-${id}@example.com`,
        username: `forhu-plan-${id}`,
        role: "LAWYER" as const,
        tenantId: kr,
        paymentPlanId: start.id,
        approvalStatus: "ACTIVE" as const,
      })),
    });
  });

  after(async () => {
    await prisma.paymentPlanSubscription.deleteMany({ where: { userId: { in: [newKrLawyer, oldKrLawyer] } } });
    await prisma.notification.deleteMany({ where: { userId: { in: [newKrLawyer, oldKrLawyer] } } });
    await prisma.user.deleteMany({ where: { id: { in: [newKrLawyer, oldKrLawyer] } } });
    await prisma.paymentPlanStripePrice.deleteMany({ where: { paymentPlanId: { in: savedPlans.map((p) => p.id) }, stripePriceId: { startsWith: "price_kr_" } } });
    for (const { id, ...cols } of savedPlans) await prisma.paymentPlan.update({ where: { id }, data: cols });
  });

  beforeEach(async () => {
    savedTransport = { ...forhuPaymentTransport };
    savedRouting = { ...forhuPaymentRouting };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    Object.assign(forhuPaymentRouting, { ownSites: ["kr"] });
    clearForhuPaymentCache();
    calls = [];
    counter = 0;
    objects = new Map();
    await prisma.paymentPlanSubscription.deleteMany({ where: { userId: { in: [newKrLawyer, oldKrLawyer] } } });
    await prisma.paymentPlanStripePrice.deleteMany({ where: { paymentPlanId: { in: savedPlans.map((p) => p.id) }, stripePriceId: { startsWith: "price_kr_" } } });
    for (const { id, ...cols } of savedPlans) await prisma.paymentPlan.update({ where: { id }, data: cols });
    standard = await tierPlan("standard");
    pro = await tierPlan("pro");
  });

  afterEach(() => {
    Object.assign(forhuPaymentTransport, savedTransport);
    Object.assign(forhuPaymentRouting, savedRouting);
  });

  it("subscribes a new KR lawyer on the Korea account, on the tier's Korea Price, in won", async () => {
    const result = await PaymentPlanBillingSvc.startCheckout(newKrLawyer, "standard", undefined);

    expect(result.checkout).to.include({ publishableKey: "pk_test_kr" });
    const price = calls.find((c) => c.path === "/prices")!;
    expect(price).to.include({ tenant: "kr" });
    expect(price.body).to.include({ currency: "krw", unit_amount: 29_000 });
    const session = calls.find((c) => c.path === "/checkout/sessions")!;
    expect(session.tenant).to.equal("kr");
    expect(session.body.line_items).to.deep.equal([{ price: "price_kr_2", quantity: 1 }]);

    const stored = await prisma.paymentPlanStripePrice.findUniqueOrThrow({ where: { paymentPlanId_stripeTenant: { paymentPlanId: standard.id, stripeTenant: "kr" } } });
    expect(stored).to.include({ stripeProductId: "prod_kr_1", stripePriceId: "price_kr_2", amountMinor: 29_000, currency: "KRW" });
    // The shared account's Price on the tier itself is left alone.
    expect((await tierPlan("standard")).stripePriceId).to.equal(standard.stripePriceId);
    expect(await prisma.paymentPlanSubscription.findUniqueOrThrow({ where: { id: result.subscriptionId } })).to.include({ stripeTenant: "kr", stripePriceId: "price_kr_2" });
  });

  it("reuses the tier's Korea Price for the next KR subscriber", async () => {
    const first = await PaymentPlanStripeSyncSvc.ensureStripePrice(standard, "kr");
    const again = await PaymentPlanStripeSyncSvc.ensureStripePrice(standard, "kr");
    expect(again).to.equal(first);
    expect(calls.filter((c) => c.path === "/prices")).to.have.length(1);
  });

  it("changes the tier of a KR lawyer who subscribed before the move on the shared account, with its shared Price", async () => {
    const row = await liveRow(oldKrLawyer, standard, "uk", "sub_old_kr", standard.stripePriceId ?? "price_uk_standard");
    await PaymentPlanBillingSvc.changePlan(oldKrLawyer, "pro");

    const update = calls.find((c) => c.method === "POST" && c.path === "/subscriptions/sub_old_kr")!;
    expect(update.tenant).to.equal("uk");
    const proSharedPrice = (await tierPlan("pro")).stripePriceId;
    expect(update.body.items[0].price).to.equal(proSharedPrice);
    expect(calls.some((c) => c.tenant === "kr")).to.equal(false);
    expect(await prisma.paymentPlanSubscription.findUniqueOrThrow({ where: { id: row.id } })).to.include({ paymentPlanId: pro.id, stripeTenant: "uk" });
  });

  it("schedules a KR subscriber's downgrade on the Korea account, with the lower tier's Korea Price", async () => {
    const krPro = await PaymentPlanStripeSyncSvc.ensureStripePrice(pro, "kr");
    const row = await liveRow(newKrLawyer, pro, "kr", "sub_new_kr", krPro);
    calls = [];

    await PaymentPlanBillingSvc.changePlan(newKrLawyer, "standard");
    const scheduled = calls.filter((c) => c.path.startsWith("/subscription-schedules"));
    expect(scheduled.map((c) => [c.method, c.tenant])).to.deep.equal([
      ["POST", "kr"],
      ["POST", "kr"],
    ]);
    const krStandard = (await prisma.paymentPlanStripePrice.findUniqueOrThrow({ where: { paymentPlanId_stripeTenant: { paymentPlanId: standard.id, stripeTenant: "kr" } } })).stripePriceId;
    expect(scheduled[1].body.phases[1].items[0].price).to.equal(krStandard);
    expect(await prisma.paymentPlanSubscription.findUniqueOrThrow({ where: { id: row.id } })).to.include({ scheduledPaymentPlanId: standard.id });
  });

  it("starts a new period on a renewal, reading the subscription from its own account", async () => {
    const krPro = await PaymentPlanStripeSyncSvc.ensureStripePrice(pro, "kr");
    await liveRow(newKrLawyer, pro, "kr", "sub_renew_kr", krPro);
    calls = [];
    const event = {
      id: `evt_${crypto.randomUUID()}`,
      type: "invoice.paid",
      data: { object: { id: `in_${crypto.randomUUID()}`, billing_reason: "subscription_cycle", parent: { subscription_details: { subscription: "sub_renew_kr" } } } },
    } as unknown as Stripe.Event;
    expect(await PaymentPlanBillingSvc.handleStripeEvent(event)).to.deep.equal({ handled: true });
    expect(calls.at(-1)).to.include({ method: "GET", path: "/subscriptions/sub_renew_kr", tenant: "kr" });
  });

  it("recognises a tier by its Korea Price when the subscription changes", async () => {
    const krPro = await PaymentPlanStripeSyncSvc.ensureStripePrice(pro, "kr");
    const row = await liveRow(newKrLawyer, standard, "kr", "sub_sync_kr", krPro);
    const event = { id: `evt_${crypto.randomUUID()}`, type: "customer.subscription.updated", data: { object: subscription("sub_sync_kr", krPro, "prod_kr_unknown") } } as unknown as Stripe.Event;
    await PaymentPlanBillingSvc.handleStripeEvent(event);
    expect(await prisma.paymentPlanSubscription.findUniqueOrThrow({ where: { id: row.id } })).to.include({ paymentPlanId: pro.id });
  });
});
