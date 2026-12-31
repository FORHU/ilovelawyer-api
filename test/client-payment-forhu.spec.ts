/** The client app's past payments through forhu-payment (step 7 of the move). Clients can't buy
 * anything now, but a payment row remembers the Stripe account it was taken on, and the status check
 * and refunds go back to that account. The repository is monkeypatched like
 * client-stripe-checkout.spec.ts; a fake forhu-payment keeps each account's sessions apart. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import ClientBillingSvc from "../src/services/client-billing.service";
import ClientPaymentRepo from "../src/repositories/client-payment.repository";
import { stripeClientRefunder } from "../src/payments/client-refunds";
import { clearForhuPaymentCache, forhuPaymentRouting, forhuPaymentTransport } from "../src/payments/forhu-payment";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string };

describe("Client payments through forhu-payment", () => {
  const REPO_KEYS = ["findForUser", "settle"] as const;
  let savedRepo: Record<string, unknown>;
  let savedTransport: typeof forhuPaymentTransport;
  let savedRouting: typeof forhuPaymentRouting;
  let payments: Map<string, any>;
  let sessions: Map<string, any>;
  let calls: Call[];

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "").split("?")[0];
    const tenant = headers["forhu-tenant"];
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const method = init.method!;
    calls.push({ method, path, tenant, body, idempotencyKey: headers["idempotency-key"] });

    if (path === "/me") return json(200, { tenants: [{ code: "uk", stripe_publishable_key: "pk_test_uk" }, { code: "kr", stripe_publishable_key: "pk_test_kr" }] });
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
    repo.findForUser = async (id: string) => (payments.has(id) ? { ...payments.get(id) } : null);
    repo.settle = async (id: string, result: { paid: boolean }) => {
      const p = payments.get(id);
      if (!p || p.status !== "PENDING") return false;
      p.status = result.paid ? "SUCCEEDED" : "FAILED";
      return true;
    };

    savedTransport = { ...forhuPaymentTransport };
    savedRouting = { ...forhuPaymentRouting };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    Object.assign(forhuPaymentRouting, { ownSites: ["kr"] });
    clearForhuPaymentCache();
    sessions = new Map();
    calls = [];
  });

  afterEach(() => {
    Object.assign(ClientPaymentRepo as any, savedRepo);
    Object.assign(forhuPaymentTransport, savedTransport);
    Object.assign(forhuPaymentRouting, savedRouting);
  });

  it("settles a paid top-up when the app asks, reading the session from its own account", async () => {
    const paymentId = "pay-1";
    payments.set(paymentId, { id: paymentId, userId: "u1", caseId: "case-1", kind: "TOP_UP", provider: "STRIPE", externalId: "cs_kr_1", stripeTenant: "kr", amountMinor: 4990, currency: "KRW", credits: 25, status: "PENDING" });
    sessions.set("kr:cs_kr_1", { id: "cs_kr_1", object: "checkout.session", status: "complete", payment_status: "paid" });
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
