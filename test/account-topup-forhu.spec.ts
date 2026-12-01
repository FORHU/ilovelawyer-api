/** A lawyer's account AI top-up through forhu-payment (step 4 of the move): a KR lawyer's checkout is
 * made on the Korea Stripe account and opened with its publishable key, the row remembers that
 * account, and every later look at the session (status, the webhook, reopening) goes back to it.
 * Against the real database, like account-topup-currency.spec.ts; forhu-payment is a fake that keeps
 * each account's sessions apart, so asking the wrong account for a session fails as Stripe would. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import type Stripe from "stripe";
import type { Prisma } from "@prisma/client";
import prisma from "../src/lib/prisma";
import AccountTopUpPricingSvc from "../src/services/account-topup-pricing.service";
import AccountTopUpBillingSvc from "../src/services/account-topup-billing.service";
import { clearForhuPaymentCache, forhuPaymentRouting, forhuPaymentTransport } from "../src/payments/forhu-payment";
import { TENANT_SETTING_KEYS } from "../src/constants/tenant-settings.constants";

interface FakeSession {
  id: string;
  tenant: string;
  status: "open" | "complete" | "expired";
  payment_status: "unpaid" | "paid";
}

describe("Account AI top-up through forhu-payment", function () {
  this.timeout(20_000);
  const adminId = crypto.randomUUID();
  const krLawyer = crypto.randomUUID();
  const phLawyer = crypto.randomUUID();
  const KEYS = [TENANT_SETTING_KEYS.accountTopUpFee, TENANT_SETTING_KEYS.accountTopUpRate];
  let kr: string;
  let ph: string;
  let savedSettings: { tenantId: string; key: string; value: Prisma.JsonValue; updatedById: string | null }[];
  let savedTransport: typeof forhuPaymentTransport;
  let savedRouting: typeof forhuPaymentRouting;
  let sessions: Map<string, FakeSession>;
  let calls: { method: string; path: string; tenant: string; idempotencyKey?: string; body?: any }[];

  /** forhu-payment as ilovelawyer-api sees it: /v1/me, and checkout sessions kept per Stripe account. */
  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "");
    const tenant = headers["forhu-tenant"];
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ method: init.method!, path, tenant, idempotencyKey: headers["idempotency-key"], body });
    const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

    if (path === "/me") {
      return json(200, {
        project: { slug: "ilovelawyer" },
        tenants: [
          { code: "kr", stripe_publishable_key: "pk_test_kr" },
          { code: "uk", stripe_publishable_key: "pk_test_uk" },
        ],
      });
    }
    if (init.method === "POST" && path === "/checkout/sessions") {
      const id = `cs_test_${tenant}_${sessions.size + 1}`;
      sessions.set(id, { id, tenant, status: "open", payment_status: "unpaid" });
      return json(200, { ...sessions.get(id), object: "checkout.session", client_secret: `${id}_secret` });
    }
    const match = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
    if (init.method === "GET" && match) {
      const session = sessions.get(decodeURIComponent(match[1]));
      // A session only exists on the account that made it.
      if (!session || session.tenant !== tenant) {
        return json(404, { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "No such checkout.session", stripe_code: "resource_missing" } });
      }
      return json(200, { ...session, object: "checkout.session", client_secret: session.status === "open" ? `${session.id}_secret` : null });
    }
    return json(404, { error: { code: "NOT_FOUND", message: `fake forhu-payment has no ${init.method} ${path}` } });
  }

  function pay(sessionId: string) {
    Object.assign(sessions.get(sessionId)!, { status: "complete", payment_status: "paid" });
  }

  before(async () => {
    kr = (await prisma.tenant.findUniqueOrThrow({ where: { code: "KR" }, select: { id: true } })).id;
    ph = (await prisma.tenant.findUniqueOrThrow({ where: { code: "PH" }, select: { id: true } })).id;
    savedSettings = await prisma.tenantSetting.findMany({
      where: { tenantId: { in: [kr, ph] }, key: { in: KEYS } },
      select: { tenantId: true, key: true, value: true, updatedById: true },
    });
    const planOf = async (tenantId: string) =>
      (await prisma.paymentPlan.findUniqueOrThrow({ where: { tenantId_planType_code: { tenantId, planType: "B2B_SUBSCRIPTION", code: "standard" } } })).id;
    await prisma.user.createMany({
      data: [
        { id: adminId, email: `forhu-topup-admin-${adminId}@example.com`, username: `forhu-topup-admin-${adminId}`, role: "ADMIN" },
        { id: krLawyer, email: `forhu-topup-kr-${krLawyer}@example.com`, username: `forhu-topup-kr-${krLawyer}`, role: "LAWYER", tenantId: kr, paymentPlanId: await planOf(kr), approvalStatus: "ACTIVE" },
        { id: phLawyer, email: `forhu-topup-ph-${phLawyer}@example.com`, username: `forhu-topup-ph-${phLawyer}`, role: "LAWYER", tenantId: ph, paymentPlanId: await planOf(ph), approvalStatus: "ACTIVE" },
      ],
    });
    await AccountTopUpPricingSvc.setFee("KR", "FIXED", 1_000, adminId);
    await AccountTopUpPricingSvc.setRate("KR", 1_400, adminId);
    await AccountTopUpPricingSvc.setFee("PH", "FIXED", 0.8, adminId);
  });

  after(async () => {
    await prisma.tenantSetting.deleteMany({ where: { tenantId: { in: [kr, ph] }, key: { in: KEYS } } });
    for (const row of savedSettings) await prisma.tenantSetting.create({ data: { ...row, value: row.value as Prisma.InputJsonValue } });
    await prisma.accountAiTopUp.deleteMany({ where: { userId: { in: [krLawyer, phLawyer] } } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, krLawyer, phLawyer] } } });
  });

  beforeEach(async () => {
    savedTransport = { ...forhuPaymentTransport };
    savedRouting = { ...forhuPaymentRouting };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    Object.assign(forhuPaymentRouting, { ownSites: ["kr"] });
    clearForhuPaymentCache();
    sessions = new Map();
    calls = [];
    await prisma.accountAiTopUp.deleteMany({ where: { userId: { in: [krLawyer, phLawyer] } } });
  });

  afterEach(() => {
    Object.assign(forhuPaymentTransport, savedTransport);
    Object.assign(forhuPaymentRouting, savedRouting);
  });

  const sessionCalls = () => calls.filter((c) => c.path.startsWith("/checkout/sessions"));

  it("charges a KR lawyer on the Korea account, in won, and opens it with the Korea key", async () => {
    const result = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);

    expect(result.checkout).to.include({ provider: "STRIPE", publishableKey: "pk_test_kr" });
    const row = await prisma.accountAiTopUp.findUniqueOrThrow({ where: { id: result.topUpId } });
    expect(row).to.include({ stripeTenant: "kr", externalId: "cs_test_kr_1", currency: "KRW", totalChargedMinor: 31_000 });

    const [create] = sessionCalls();
    expect(create).to.include({ method: "POST", path: "/checkout/sessions", tenant: "kr", idempotencyKey: `account-topup-${result.topUpId}` });
    expect(create.body.line_items[0].price_data).to.include({ currency: "krw", unit_amount: 31_000 });
    expect(create.body.metadata).to.include({ kind: "ACCOUNT_TOPUP", topUpId: result.topUpId });
  });

  it("keeps a site without its own account on the shared one", async () => {
    const result = await AccountTopUpBillingSvc.startCheckout(phLawyer, 10, undefined);
    expect(result.checkout).to.include({ publishableKey: "pk_test_uk" });
    expect(await prisma.accountAiTopUp.findUniqueOrThrow({ where: { id: result.topUpId } })).to.include({ stripeTenant: "uk" });
    expect(sessionCalls()[0]).to.include({ tenant: "uk" });
  });

  it("settles a paid top-up when the app asks, reading the session from the Korea account", async () => {
    const { topUpId } = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);
    pay("cs_test_kr_1");
    expect(await AccountTopUpBillingSvc.status(krLawyer, topUpId)).to.include({ status: "SUCCEEDED" });
    expect(sessionCalls().at(-1)).to.include({ method: "GET", path: "/checkout/sessions/cs_test_kr_1", tenant: "kr" });
  });

  it("settles from Stripe's webhook, checking the session on the account it was made on", async () => {
    const { topUpId } = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);
    pay("cs_test_kr_1");
    const event = {
      id: `evt_${crypto.randomUUID()}`,
      type: "checkout.session.completed",
      data: { object: { id: "cs_test_kr_1", client_reference_id: topUpId, metadata: { kind: "ACCOUNT_TOPUP", topUpId } } },
    } as unknown as Stripe.Event;
    expect(await AccountTopUpBillingSvc.handleStripeEvent(event)).to.deep.equal({ handled: true });
    expect(await prisma.accountAiTopUp.findUniqueOrThrow({ where: { id: topUpId } })).to.include({ status: "SUCCEEDED" });
    expect(sessionCalls().at(-1)).to.include({ method: "GET", tenant: "kr" });
  });

  it("shows the same open checkout again, with the Korea key, instead of opening a second", async () => {
    const first = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);
    const again = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);
    expect(again.topUpId).to.equal(first.topUpId);
    expect(again.checkout).to.include({ clientSecret: "cs_test_kr_1_secret", publishableKey: "pk_test_kr" });
    expect(sessionCalls().filter((c) => c.method === "POST")).to.have.length(1);
  });

  it("keeps finishing a Korea top-up on the Korea account after KR is taken off the list", async () => {
    const { topUpId } = await AccountTopUpBillingSvc.startCheckout(krLawyer, 30_000, undefined);
    pay("cs_test_kr_1");
    forhuPaymentRouting.ownSites = [];
    expect(await AccountTopUpBillingSvc.status(krLawyer, topUpId)).to.include({ status: "SUCCEEDED" });
    expect(sessionCalls().at(-1)).to.include({ method: "GET", tenant: "kr" });
  });
});
