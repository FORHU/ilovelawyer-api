/** The client app's top-ups through forhu-payment (step 7 of the move). Client accounts are all on the
 * UK site, so their payments are on the shared account ("uk"), now through forhu-payment while
 * PAYMENTS_VIA_FORHU is on; the row remembers its account, and the status check and refunds go back to
 * it. The routing would follow a client's site if one ever had its own account. The repository is
 * monkeypatched like client-stripe-checkout.spec.ts; the real Stripe provider talks to a fake
 * forhu-payment that keeps each account's sessions apart. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import ClientBillingSvc from "../src/services/client-billing.service";
import ClientPaymentRepo from "../src/repositories/client-payment.repository";
import { setClientPaymentProvider, stripeClientPaymentProvider } from "../src/payments/client-payment-provider";
import { stripeClientRefunder } from "../src/payments/client-refunds";
import { clearForhuPaymentCache, forhuPaymentRouting, forhuPaymentTransport } from "../src/payments/forhu-payment";
import { clientPriceRows, installClientPricing, type ClientPricingState } from "./support/client-pricing-fixture";
import { CLIENT_URL, USER_APP_URL } from "../src/config";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string };

describe("Client top-ups through forhu-payment", () => {
  const REPO_KEYS = ["create", "setExternalId", "findEmail", "findSiteCode", "creditsOf", "hasPaidTopUp", "findForUser", "settle"] as const;
  let savedRepo: Record<string, unknown>;
  let savedTransport: typeof forhuPaymentTransport;
  let savedRouting: typeof forhuPaymentRouting;
  let restorePricing: () => void;
  const savedUserAppUrl = [...USER_APP_URL];
  const savedClientUrl = [...CLIENT_URL];
  let payments: Map<string, any>;
  let sessions: Map<string, any>;
  let calls: Call[];
  let siteCode: string | null;

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "").split("?")[0];
    const tenant = headers["forhu-tenant"];
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const method = init.method!;
    calls.push({ method, path, tenant, body, idempotencyKey: headers["idempotency-key"] });

    if (path === "/me") return json(200, { tenants: [{ code: "uk", stripe_publishable_key: "pk_test_uk" }, { code: "kr", stripe_publishable_key: "pk_test_kr" }] });
    if (method === "POST" && path === "/checkout/sessions") {
      const id = `cs_${tenant}_${sessions.size + 1}`;
      sessions.set(`${tenant}:${id}`, { id, object: "checkout.session", status: "open", payment_status: "unpaid", payment_intent: `pi_${id}`, client_secret: `${id}_secret` });
      return json(200, sessions.get(`${tenant}:${id}`));
    }
    const hit = /^\/checkout\/sessions\/([^/]+)$/.exec(path);
    if (method === "GET" && hit) {
      const session = sessions.get(`${tenant}:${decodeURIComponent(hit[1])}`);
      return session ? json(200, session) : json(404, { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "No such checkout.session" } });
    }
    if (method === "POST" && path === "/refunds") return json(200, { id: "re_1", object: "refund", status: "succeeded" });
    return json(404, { error: { code: "NOT_FOUND", message: `fake forhu-payment has no ${method} ${path}` } });
  }

  beforeEach(() => {
    const repo = ClientPaymentRepo as any;
    savedRepo = Object.fromEntries(REPO_KEYS.map((k) => [k, repo[k]]));
    payments = new Map();
    repo.create = async (data: any) => {
      const row = { id: `pay-${payments.size + 1}`, usedAt: null, createdAt: new Date(), stripeTenant: "uk", ...data };
      payments.set(row.id, row);
      return { ...row };
    };
    repo.setExternalId = async (id: string, externalId: string) => (payments.get(id).externalId = externalId);
    repo.findEmail = async () => "client@example.com";
    repo.findSiteCode = async () => siteCode;
    repo.creditsOf = async () => 3;
    repo.hasPaidTopUp = async () => false;
    repo.findForUser = async (id: string) => (payments.has(id) ? { ...payments.get(id) } : null);
    repo.settle = async (id: string, result: { paid: boolean }) => {
      const p = payments.get(id);
      if (!p || p.status !== "PENDING") return false;
      p.status = result.paid ? "SUCCEEDED" : "FAILED";
      return true;
    };
    restorePricing = installClientPricing({ rows: clientPriceRows(), promos: [], redemptions: {} } as unknown as ClientPricingState);
    USER_APP_URL.splice(0, USER_APP_URL.length, "https://app.example.com");
    CLIENT_URL.splice(0, CLIENT_URL.length, "http://localhost:3004");

    savedTransport = { ...forhuPaymentTransport };
    savedRouting = { ...forhuPaymentRouting };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    Object.assign(forhuPaymentRouting, { ownSites: ["kr"] });
    setClientPaymentProvider(stripeClientPaymentProvider);
    clearForhuPaymentCache();
    sessions = new Map();
    calls = [];
    siteCode = "UK";
  });

  afterEach(() => {
    Object.assign(ClientPaymentRepo as any, savedRepo);
    restorePricing();
    USER_APP_URL.splice(0, USER_APP_URL.length, ...savedUserAppUrl);
    CLIENT_URL.splice(0, CLIENT_URL.length, ...savedClientUrl);
    Object.assign(forhuPaymentTransport, savedTransport);
    Object.assign(forhuPaymentRouting, savedRouting);
    setClientPaymentProvider(null);
  });

  it("takes a UK client's top-up on the shared account through forhu-payment, opened with its key", async () => {
    const started = await ClientBillingSvc.topUp("u1", "case-1", { packId: "p25" });

    expect(started.checkout).to.include({ publishableKey: "pk_test_uk", clientSecret: "cs_uk_1_secret" });
    expect(payments.get(started.paymentId)).to.include({ stripeTenant: "uk", externalId: "cs_uk_1", status: "PENDING" });
    const create = calls.find((c) => c.path === "/checkout/sessions")!;
    expect(create).to.include({ method: "POST", tenant: "uk", idempotencyKey: `client-payment-${started.paymentId}` });
    expect(create.body.line_items[0].price_data).to.include({ unit_amount: 499 });
  });

  it("would follow a client's site onto its own account if it had one", async () => {
    siteCode = "KR";
    const started = await ClientBillingSvc.topUp("u1", "case-1", { packId: "p25" });
    expect(started.checkout).to.include({ publishableKey: "pk_test_kr" });
    expect(payments.get(started.paymentId)).to.include({ stripeTenant: "kr" });
  });

  it("settles a paid top-up when the app asks, reading the session from its own account", async () => {
    siteCode = "KR";
    const { paymentId } = await ClientBillingSvc.topUp("u1", "case-1", { packId: "p25" });
    Object.assign(sessions.get("kr:cs_kr_1"), { status: "complete", payment_status: "paid" });
    expect(await ClientBillingSvc.paymentStatus("u1", paymentId)).to.include({ status: "SUCCEEDED" });
    expect(calls.at(-1)).to.include({ method: "GET", path: "/checkout/sessions/cs_kr_1", tenant: "kr" });
  });

  it("refunds on the account the payment was taken on", async () => {
    sessions.set("kr:cs_kr_9", { id: "cs_kr_9", status: "complete", payment_status: "paid", payment_intent: "pi_kr_9" });
    const result = await stripeClientRefunder({ refundId: "r1", paymentId: "pay-1", checkoutSessionId: "cs_kr_9", stripeTenant: "kr", amountMinor: 499 });

    expect(result).to.include({ externalId: "re_1", status: "SUCCEEDED" });
    expect(calls.map((c) => [c.method, c.path, c.tenant])).to.deep.equal([
      ["GET", "/checkout/sessions/cs_kr_9", "kr"],
      ["POST", "/refunds", "kr"],
    ]);
    expect(calls[1]).to.include({ idempotencyKey: "client-refund-r1" });
    expect(calls[1].body).to.include({ payment_intent: "pi_kr_9", amount: 499 });
  });
});
