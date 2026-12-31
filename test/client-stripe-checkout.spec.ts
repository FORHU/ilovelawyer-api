/** Client app payments through Stripe Checkout (ilovelawyer-api#537). Clients can't start a payment
 * any more (credit top-ups were withdrawn), but one still PENDING from before settles once, on the
 * webhook or when the app asks, and a retried webhook is never applied twice. Stripe is a fake
 * forhu-payment; no live Postgres: the repository is monkeypatched, same idiom as
 * test/client-billing.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import Stripe from "stripe";
import ClientBillingSvc, { returnOrigin } from "../src/services/client-billing.service";
import StripeWebhookSvc from "../src/services/stripe-webhook.service";
import ClientPaymentRepo from "../src/repositories/client-payment.repository";
import { outcomeOfSession } from "../src/payments/client-payment-provider";
import { clearForhuPaymentCache, forhuPaymentTransport } from "../src/payments/forhu-payment";
import { CLIENT_URL, USER_APP_URL } from "../src/config";

function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code };
  }
}

function sessionEvent(id: string, type: string, session: Record<string, unknown>): Stripe.Event {
  return { id, type, data: { object: session } } as unknown as Stripe.Event;
}

type Session = { status: string; payment_status: string };

describe("Client app payments through Stripe Checkout", () => {
  let restore: () => void;
  let savedTransport: typeof forhuPaymentTransport;
  let payments: Map<string, any>;
  let credits: Record<string, number>;
  let recordedEvents: Set<string>;
  /** What the fake Stripe says the checkout is, or an Error when it can't be reached. */
  let session: Session | Error;

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  async function fakeForhu(url: string): Promise<Response> {
    if (session instanceof Error) throw session;
    const id = /\/checkout\/sessions\/([^/?]+)/.exec(url)?.[1];
    return id ? json(200, { id: decodeURIComponent(id), object: "checkout.session", ...session }) : json(404, { error: { code: "NOT_FOUND", message: url } });
  }

  /** A 25-credit top-up on case-1, still at Stripe from before top-ups were withdrawn. */
  function pendingTopUp(id = "pay-1", userId = "u1") {
    payments.set(id, {
      id,
      userId,
      caseId: "case-1",
      kind: "TOP_UP",
      provider: "STRIPE",
      externalId: `cs_test_${id}`,
      stripeTenant: "uk",
      amountMinor: 499,
      currency: "USD",
      credits: 25,
      promoCode: null,
      status: "PENDING",
      failureReason: null,
      createdAt: new Date(),
    });
  }

  const savedUserAppUrl = [...USER_APP_URL];
  const savedClientUrl = [...CLIENT_URL];

  beforeEach(() => {
    restore = stash(ClientPaymentRepo, ["findForUser", "findById", "settle", "recordWebhookEvent", "isWebhookEventRecorded"]);
    payments = new Map();
    credits = { "case-1": 3 };
    recordedEvents = new Set();
    session = { status: "open", payment_status: "unpaid" };
    USER_APP_URL.splice(0, USER_APP_URL.length, "https://app.example.com", "https://ilovelawyer.example.com");
    CLIENT_URL.splice(0, CLIENT_URL.length, "http://localhost:3004");

    const repo = ClientPaymentRepo as any;
    repo.findForUser = async (id: string, userId: string) => {
      const p = payments.get(id);
      return p && p.userId === userId ? { ...p } : null;
    };
    repo.findById = async (id: string) => (payments.has(id) ? { ...payments.get(id) } : null);
    // The real settle is one conditional update: only a PENDING payment moves, once.
    repo.settle = async (id: string, result: { paid: boolean; reason?: string }) => {
      const p = payments.get(id);
      if (!p || p.status !== "PENDING") return false;
      p.status = result.paid ? "SUCCEEDED" : "FAILED";
      if (!result.paid) p.failureReason = result.reason;
      if (result.paid && p.kind === "TOP_UP" && p.caseId) credits[p.caseId] = (credits[p.caseId] ?? 0) + p.credits;
      return true;
    };
    repo.recordWebhookEvent = async (id: string) => {
      if (recordedEvents.has(id)) return false;
      recordedEvents.add(id);
      return true;
    };
    repo.isWebhookEventRecorded = async (id: string) => recordedEvents.has(id);

    savedTransport = { ...forhuPaymentTransport };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    clearForhuPaymentCache();
  });

  afterEach(() => {
    restore();
    Object.assign(forhuPaymentTransport, savedTransport);
    USER_APP_URL.splice(0, USER_APP_URL.length, ...savedUserAppUrl);
    CLIENT_URL.splice(0, CLIENT_URL.length, ...savedClientUrl);
  });

  describe("returnOrigin", () => {
    it("sends the payer back where they came from when it's a known app origin, else the first USER_APP_URL", () => {
      expect(returnOrigin("https://ilovelawyer.example.com/")).to.equal("https://ilovelawyer.example.com");
      expect(returnOrigin("http://localhost:3004")).to.equal("http://localhost:3004");
      expect(returnOrigin("https://evil.example.com")).to.equal("https://app.example.com");
      expect(returnOrigin(undefined)).to.equal("https://app.example.com");
    });
  });

  describe("paymentStatus (the app asking about a payment)", () => {
    it("settles a paid checkout at once, without waiting for the webhook, and adds its credits", async () => {
      pendingTopUp();
      session = { status: "complete", payment_status: "paid" };
      expect(await ClientBillingSvc.paymentStatus("u1", "pay-1")).to.include({ status: "SUCCEEDED", kind: "TOP_UP" });
      expect(credits["case-1"]).to.equal(28);
    });

    it("fails an expired checkout, and leaves one still open alone", async () => {
      pendingTopUp();
      expect(await ClientBillingSvc.paymentStatus("u1", "pay-1")).to.include({ status: "PENDING" });
      session = { status: "expired", payment_status: "unpaid" };
      const after = await ClientBillingSvc.paymentStatus("u1", "pay-1");
      expect(after).to.include({ status: "FAILED" });
      expect(after.failureReason).to.match(/expired/);
    });

    it("leaves the payment PENDING when Stripe can't be reached", async () => {
      pendingTopUp();
      session = new Error("timeout");
      expect(await ClientBillingSvc.paymentStatus("u1", "pay-1")).to.include({ status: "PENDING" });
    });

    it("answers 404 for another client's payment", async () => {
      pendingTopUp();
      expect(await errorOf(ClientBillingSvc.paymentStatus("u2", "pay-1"))).to.deep.include({ status: 404 });
    });
  });

  describe("handleStripeEvent (the webhook)", () => {
    const completed = (paymentId: string, extra: Record<string, unknown> = {}) => ({
      id: `cs_test_${paymentId}`,
      status: "complete",
      payment_status: "paid",
      metadata: { paymentId },
      client_reference_id: paymentId,
      ...extra,
    });

    it("settles a paid checkout, and adds a top-up's credits", async () => {
      pendingTopUp();
      await ClientBillingSvc.handleStripeEvent(sessionEvent("evt_1", "checkout.session.completed", completed("pay-1")));
      expect(payments.get("pay-1").status).to.equal("SUCCEEDED");
      expect(credits["case-1"]).to.equal(28);
    });

    it("applies a retried delivery only once", async () => {
      pendingTopUp();
      const event = sessionEvent("evt_1", "checkout.session.completed", completed("pay-1"));
      await StripeWebhookSvc.handle(event);
      expect(await StripeWebhookSvc.handle(event)).to.deep.equal({ duplicate: true });
      expect(credits["case-1"]).to.equal(28);
    });

    it("never pays twice when the webhook and the app both settle the same payment", async () => {
      pendingTopUp();
      session = { status: "complete", payment_status: "paid" };
      await ClientBillingSvc.paymentStatus("u1", "pay-1");
      await ClientBillingSvc.handleStripeEvent(sessionEvent("evt_1", "checkout.session.completed", completed("pay-1")));
      expect(credits["case-1"]).to.equal(28);
    });

    it("waits on a completed checkout whose bank payment is still clearing, then settles on its outcome", async () => {
      pendingTopUp();
      await ClientBillingSvc.handleStripeEvent(sessionEvent("evt_1", "checkout.session.completed", completed("pay-1", { payment_status: "unpaid" })));
      expect(payments.get("pay-1").status).to.equal("PENDING");
      await ClientBillingSvc.handleStripeEvent(sessionEvent("evt_2", "checkout.session.async_payment_failed", completed("pay-1", { payment_status: "unpaid" })));
      expect(payments.get("pay-1").status).to.equal("FAILED");
    });

    it("fails an expired checkout", async () => {
      pendingTopUp();
      await ClientBillingSvc.handleStripeEvent(sessionEvent("evt_1", "checkout.session.expired", completed("pay-1", { status: "expired", payment_status: "unpaid" })));
      expect(payments.get("pay-1")).to.include({ status: "FAILED" });
    });

    it("ignores a session that isn't one of ours, or doesn't match the payment it names", async () => {
      pendingTopUp();
      await StripeWebhookSvc.handle(sessionEvent("evt_1", "checkout.session.completed", completed("pay-from-another-env")));
      await StripeWebhookSvc.handle(sessionEvent("evt_2", "checkout.session.completed", completed("pay-1", { id: "cs_test_other" })));
      expect(payments.get("pay-1").status).to.equal("PENDING");
      expect(recordedEvents).to.deep.equal(new Set(["evt_1", "evt_2"]));
    });

    it("acknowledges events it doesn't handle", async () => {
      expect(await StripeWebhookSvc.handle(sessionEvent("evt_1", "customer.created", {}))).to.deep.equal({ duplicate: false });
    });
  });

  describe("outcomeOfSession", () => {
    it("reads Stripe's session state", () => {
      expect(outcomeOfSession({ status: "complete", payment_status: "paid" })).to.equal("paid");
      expect(outcomeOfSession({ status: "complete", payment_status: "unpaid" })).to.equal("open");
      expect(outcomeOfSession({ status: "open", payment_status: "unpaid" })).to.equal("open");
      expect(outcomeOfSession({ status: "expired", payment_status: "unpaid" })).to.equal("expired");
    });
  });
});
