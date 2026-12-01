/** A firm's card on file and its charges through forhu-payment (step 6 of the move). A Stripe customer
 * and its cards exist on one account only, so a KR firm's first card goes to the Korea account, a firm
 * that already has a customer on the shared account keeps adding cards there, and charges, their
 * status and refunds run on the account the card is on. Against the real database, with the real
 * Stripe card provider talking to a fake forhu-payment that keeps each account's objects apart. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import type Stripe from "stripe";
import prisma from "../src/lib/prisma";
import OrganizationCardSvc from "../src/services/organization-card.service";
import OrganizationChargeSvc from "../src/services/organization-charge.service";
import ClientRequestAdminSvc from "../src/services/client-request-admin.service";
import ClientBillingSvc from "../src/services/client-billing.service";
import { setOrganizationCardProvider, stripeOrganizationCardProvider } from "../src/payments/organization-card-provider";
import { clearForhuPaymentCache, forhuPaymentRouting, forhuPaymentTransport } from "../src/payments/forhu-payment";
import { CLIENT_URL } from "../src/config";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string };

describe("Firm cards and charges through forhu-payment", function () {
  this.timeout(20_000);
  const APP_ORIGIN = "https://app.forhu-card.test";
  const ownerId = crypto.randomUUID();
  const oldOwnerId = crypto.randomUUID();
  const adminId = crypto.randomUUID();
  const krFirm = crypto.randomUUID();
  const oldKrFirm = crypto.randomUUID();
  const savedClientUrl = [...CLIENT_URL];
  let savedTransport: typeof forhuPaymentTransport;
  let savedRouting: typeof forhuPaymentRouting;
  let calls: Call[];
  let counter: number;
  let sessions: Map<string, any>;
  let declineNext: boolean;

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "").split("?")[0];
    const tenant = headers["forhu-tenant"];
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const method = init.method!;
    calls.push({ method, path, tenant, body, idempotencyKey: headers["idempotency-key"] });

    if (method === "POST" && path === "/customers") return json(200, { id: `cus_${tenant}_${++counter}`, object: "customer" });
    if (method === "POST" && path === "/checkout/sessions") {
      const id = `cs_${tenant}_${++counter}`;
      sessions.set(`${tenant}:${id}`, { id, object: "checkout.session", mode: "setup", customer: body.customer, metadata: body.metadata, status: "open" });
      return json(200, { ...sessions.get(`${tenant}:${id}`), url: `https://checkout.stripe.com/c/pay/${id}` });
    }
    const session = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
    if (method === "GET" && session) {
      const found = sessions.get(`${tenant}:${decodeURIComponent(session[1])}`);
      if (!found) return json(404, { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "No such checkout.session" } });
      return json(200, found);
    }
    if (method === "POST" && /^\/customers\/[^/]+$/.test(path)) return json(200, { object: "customer" });
    if (method === "POST" && /^\/payment-methods\/[^/]+\/detach$/.test(path)) return json(200, { object: "payment_method" });
    if (method === "POST" && path === "/payment-intents") {
      if (declineNext) {
        return json(402, {
          error: { code: "STRIPE_ERROR", type: "card_error", message: "Your card was declined.", stripe_code: "card_declined", payment_intent_id: `pi_${tenant}_declined`, retryable: false },
        });
      }
      return json(200, { id: `pi_${tenant}_${++counter}`, object: "payment_intent", status: "succeeded", latest_charge: { id: "ch_1", receipt_url: "https://pay.stripe.com/receipts/1" } });
    }
    if (method === "POST" && path === "/refunds") return json(200, { id: `re_${tenant}_${++counter}`, object: "refund", status: "succeeded", amount: body.amount });
    return json(404, { error: { code: "NOT_FOUND", message: `fake forhu-payment has no ${method} ${path}` } });
  }

  /** Stripe finishing the card setup: the session now holds a saved card. */
  function complete(tenant: string, sessionId: string, last4 = "4242") {
    Object.assign(sessions.get(`${tenant}:${sessionId}`), {
      status: "complete",
      setup_intent: { status: "succeeded", payment_method: { id: `pm_${sessionId}`, card: { brand: "visa", last4, exp_month: 12, exp_year: 2031 } } },
    });
  }

  before(async () => {
    const kr = await prisma.tenant.findUniqueOrThrow({ where: { code: "KR" }, select: { id: true } });
    await prisma.user.createMany({
      data: [
        { id: ownerId, email: `forhu-card-${ownerId}@example.com`, username: `forhu-card-${ownerId}`, tenantId: kr.id },
        { id: oldOwnerId, email: `forhu-card-${oldOwnerId}@example.com`, username: `forhu-card-${oldOwnerId}`, tenantId: kr.id },
        { id: adminId, email: `forhu-card-admin-${adminId}@example.com`, username: `forhu-card-admin-${adminId}`, role: "ADMIN" },
      ],
    });
    for (const [id, name, owner] of [
      [krFirm, "Forhu Card KR Firm", ownerId],
      [oldKrFirm, "Forhu Card Old KR Firm", oldOwnerId],
    ]) {
      await prisma.organization.create({
        data: { id, name, slug: `forhu-card-${id}`, tenantId: kr.id, createdById: owner, members: { create: { userId: owner, role: "OWNER", status: "ACCEPTED" } } },
      });
    }
    if (!CLIENT_URL.includes(APP_ORIGIN)) CLIENT_URL.push(APP_ORIGIN);
  });

  after(async () => {
    await prisma.organizationCharge.deleteMany({ where: { organizationId: { in: [krFirm, oldKrFirm] } } });
    await prisma.organizationBilling.deleteMany({ where: { organizationId: { in: [krFirm, oldKrFirm] } } });
    await prisma.organizationMember.deleteMany({ where: { organizationId: { in: [krFirm, oldKrFirm] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [krFirm, oldKrFirm] } } });
    await prisma.user.deleteMany({ where: { id: { in: [ownerId, oldOwnerId, adminId] } } });
    CLIENT_URL.splice(0, CLIENT_URL.length, ...savedClientUrl);
  });

  beforeEach(async () => {
    savedTransport = { ...forhuPaymentTransport };
    savedRouting = { ...forhuPaymentRouting };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    Object.assign(forhuPaymentRouting, { ownSites: ["kr"] });
    setOrganizationCardProvider(stripeOrganizationCardProvider);
    clearForhuPaymentCache();
    calls = [];
    counter = 0;
    sessions = new Map();
    declineNext = false;
    await prisma.organizationCharge.deleteMany({ where: { organizationId: { in: [krFirm, oldKrFirm] } } });
    await prisma.organizationBilling.deleteMany({ where: { organizationId: { in: [krFirm, oldKrFirm] } } });
  });

  afterEach(() => {
    Object.assign(forhuPaymentTransport, savedTransport);
    Object.assign(forhuPaymentRouting, savedRouting);
    setOrganizationCardProvider(null);
  });

  const setupWebhook = (sessionId: string, organizationId: string) =>
    ClientBillingSvc.handleStripeEvent({
      id: `evt_${crypto.randomUUID()}`,
      type: "checkout.session.completed",
      data: { object: { id: sessionId, mode: "setup", metadata: { purpose: "organization_card", organizationId } } },
    } as unknown as Stripe.Event);

  async function cardOnKrAccount() {
    await prisma.organizationBilling.create({
      data: { organizationId: krFirm, provider: "STRIPE", customerId: "cus_kr_firm", paymentMethodId: "pm_kr_firm", stripeTenant: "kr", brand: "visa", last4: "4242" },
    });
  }

  const charge = (organizationId: string) =>
    prisma.organizationCharge.create({ data: { organizationId, kind: "PER_CASE_FEE", status: "PENDING", amountMinor: 50_000, currency: "KRW" } });

  it("makes a KR firm's first customer and card setup on the Korea account", async () => {
    const { url } = await OrganizationCardSvc.startSetup({ organizationId: krFirm }, ownerId, `${APP_ORIGIN}/settings/billing`);

    expect(url).to.equal("https://checkout.stripe.com/c/pay/cs_kr_2");
    expect(calls.map((c) => [c.method, c.path, c.tenant])).to.deep.equal([
      ["POST", "/customers", "kr"],
      ["POST", "/checkout/sessions", "kr"],
    ]);
    expect(calls[1].body).to.deep.include({ mode: "setup", customer: "cus_kr_1" });
    expect(await prisma.organizationBilling.findUniqueOrThrow({ where: { organizationId: krFirm } })).to.include({ customerId: "cus_kr_1", stripeTenant: "kr" });
  });

  it("saves the card from the webhook, reading the session and setting the default on the Korea account", async () => {
    await OrganizationCardSvc.startSetup({ organizationId: krFirm }, ownerId, `${APP_ORIGIN}/settings/billing`);
    complete("kr", "cs_kr_2", "1881");
    calls = [];

    await setupWebhook("cs_kr_2", krFirm);
    expect(await OrganizationCardSvc.get({ organizationId: krFirm })).to.include({ last4: "1881", provider: "STRIPE" });
    expect(calls.map((c) => [c.method, c.path, c.tenant])).to.deep.equal([
      ["GET", "/checkout/sessions/cs_kr_2", "kr"],
      ["POST", "/customers/cus_kr_1", "kr"],
    ]);
  });

  it("keeps a firm with a customer on the shared account adding cards there", async () => {
    await prisma.organizationBilling.create({ data: { organizationId: oldKrFirm, provider: "STRIPE", customerId: "cus_uk_old", paymentMethodId: "pm_uk_old" } });
    await OrganizationCardSvc.startSetup({ organizationId: oldKrFirm }, oldOwnerId, `${APP_ORIGIN}/settings/billing`);

    expect(calls.map((c) => [c.method, c.path, c.tenant])).to.deep.equal([["POST", "/checkout/sessions", "uk"]]);
    expect(calls[0].body).to.deep.include({ customer: "cus_uk_old" });
    expect(await prisma.organizationBilling.findUniqueOrThrow({ where: { organizationId: oldKrFirm } })).to.include({ stripeTenant: "uk" });
  });

  it("charges the card on the account it's saved on, and remembers that account on the charge", async () => {
    await cardOnKrAccount();
    const { id } = await charge(krFirm);
    expect(await OrganizationChargeSvc.attempt(id)).to.equal("SUCCEEDED");

    const sent = calls.find((c) => c.path === "/payment-intents")!;
    expect(sent).to.include({ tenant: "kr", idempotencyKey: `organization-charge-${id}-1` });
    expect(sent.body).to.include({ amount: 50_000, currency: "krw", customer: "cus_kr_firm", payment_method: "pm_kr_firm", off_session: true });
    expect(await prisma.organizationCharge.findUniqueOrThrow({ where: { id } })).to.include({ status: "SUCCEEDED", stripeTenant: "kr", paymentIntentId: "pi_kr_1" });
  });

  it("records a declined charge with the PaymentIntent Stripe made for it", async () => {
    await cardOnKrAccount();
    const { id } = await charge(krFirm);
    declineNext = true;
    expect(await OrganizationChargeSvc.attempt(id)).to.equal("FAILED");
    expect(await prisma.organizationCharge.findUniqueOrThrow({ where: { id } })).to.include({ status: "FAILED", paymentIntentId: "pi_kr_declined", failureReason: "Your card was declined." });
  });

  it("refunds a charge on the account it was made on", async () => {
    await cardOnKrAccount();
    const { id } = await charge(krFirm);
    await OrganizationChargeSvc.attempt(id);
    calls = [];

    await ClientRequestAdminSvc.refundCharge(id, { reason: "Test refund" }, adminId);
    const sent = calls.find((c) => c.path === "/refunds")!;
    expect(sent.tenant).to.equal("kr");
    expect(sent.body).to.include({ payment_intent: "pi_kr_1", amount: 50_000 });
  });
});
