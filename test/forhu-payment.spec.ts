/** The forhu-payment client (payments/forhu-payment.ts): which Stripe account a call runs on, what a
 * call sends, and how forhu-payment's failures come back in the shapes the providers already handle.
 * No network: forhuPaymentTransport.fetch is swapped for a fake, the repo's monkeypatch idiom. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import Stripe from "stripe";
import {
  clearForhuPaymentCache,
  forhu,
  ForhuPaymentError,
  forhuPaymentTransport,
  publishableKeyFor,
  stripeRefused,
  tenantFor,
} from "../src/payments/forhu-payment";

describe("tenantFor (which Stripe account a call runs on)", () => {
  const on = { ownSites: ["kr"] };

  it("puts every new object on the shared account while no site has its own", () => {
    expect(tenantFor("KR", null, { ownSites: [] })).to.equal("uk");
    expect(tenantFor("PH", null, { ownSites: [] })).to.equal("uk");
  });

  it("keeps an existing object on the account that made it", () => {
    expect(tenantFor("KR", "uk", on)).to.equal("uk");
    expect(tenantFor("UK", "kr", on)).to.equal("kr");
  });

  it("sends a new object to its site's own account once the site is listed", () => {
    expect(tenantFor("KR", null, on)).to.equal("kr");
    expect(tenantFor("kr", undefined, on)).to.equal("kr");
  });

  it("keeps sites that aren't listed, and lawyers with no site, on the shared account", () => {
    expect(tenantFor("PH", null, on)).to.equal("uk");
    expect(tenantFor("UK", null, on)).to.equal("uk");
    expect(tenantFor(null, null, on)).to.equal("uk");
    expect(tenantFor("JP", null, { ownSites: ["jp"] })).to.equal("uk");
  });

  it("refuses a stored account it doesn't know", () => {
    expect(() => tenantFor("KR", "jp", on)).to.throw(/Unknown Stripe account/);
  });
});

describe("forhu() (calling forhu-payment)", () => {
  let saved: typeof forhuPaymentTransport;
  let calls: { url: string; init: RequestInit }[];
  let answer: { status: number; body: unknown } | Error;

  beforeEach(() => {
    saved = { ...forhuPaymentTransport };
    calls = [];
    answer = { status: 200, body: { id: "cs_test_1", object: "checkout.session" } };
    Object.assign(forhuPaymentTransport, {
      baseUrl: "http://forhu.test",
      apiKey: "fp_test_abcdefgh_secretsecretsecretsecret",
      fetch: async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        if (answer instanceof Error) throw answer;
        return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { "content-type": "application/json" } });
      },
    });
    clearForhuPaymentCache();
  });
  afterEach(() => Object.assign(forhuPaymentTransport, saved));

  async function thrown(promise: Promise<unknown>): Promise<any> {
    try {
      await promise;
    } catch (err) {
      return err;
    }
    throw new Error("expected the call to fail");
  }

  it("sends the key, the tenant, the idempotency key and Stripe's params unchanged", async () => {
    const params = { mode: "payment", line_items: [{ quantity: 1, price_data: { currency: "krw", unit_amount: 50000 } }] };
    const session = await forhu<{ id: string }>("POST", "/checkout/sessions", { tenant: "kr", body: params, idempotencyKey: "account-topup-t1" });

    expect(session.id).to.equal("cs_test_1");
    expect(calls).to.have.length(1);
    const { url, init } = calls[0];
    const headers = init.headers as Record<string, string>;
    expect(url).to.equal("http://forhu.test/v1/checkout/sessions");
    expect(init.method).to.equal("POST");
    expect(headers.authorization).to.equal("Bearer fp_test_abcdefgh_secretsecretsecretsecret");
    expect(headers["forhu-tenant"]).to.equal("kr");
    expect(headers["idempotency-key"]).to.equal("account-topup-t1");
    expect(JSON.parse(init.body as string)).to.deep.equal(params);
  });

  it("puts a GET's params in the query string, arrays the way Stripe takes them", async () => {
    await forhu("GET", "/subscriptions/sub_1", { tenant: "uk", query: { expand: ["latest_invoice", "customer"] } });
    expect(calls[0].url).to.equal("http://forhu.test/v1/subscriptions/sub_1?expand%5B%5D=latest_invoice&expand%5B%5D=customer");
    expect(calls[0].init.body).to.equal(undefined);
  });

  it("turns Stripe's refusals into the Stripe error classes the providers already catch", async () => {
    answer = {
      status: 402,
      body: {
        error: {
          code: "STRIPE_ERROR",
          type: "card_error",
          message: "Your card was declined.",
          stripe_code: "card_declined",
          decline_code: "insufficient_funds",
          request_id: "req_1",
          payment_intent_id: "pi_declined",
          retryable: false,
        },
      },
    };
    const card = await thrown(forhu("POST", "/payment-intents", { tenant: "kr", body: {} }));
    expect(card).to.be.instanceOf(Stripe.errors.StripeCardError);
    expect(card.code).to.equal("card_declined");
    expect(card.decline_code).to.equal("insufficient_funds");
    expect(card.payment_intent?.id).to.equal("pi_declined");
    expect(stripeRefused(card)).to.equal(true);

    answer = { status: 400, body: { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "No such customer", stripe_code: "resource_missing", param: "customer" } } };
    const invalid = await thrown(forhu("POST", "/payment-intents", { tenant: "kr", body: {} }));
    expect(invalid).to.be.instanceOf(Stripe.errors.StripeInvalidRequestError);
    expect(invalid.param).to.equal("customer");

    answer = { status: 400, body: { error: { code: "STRIPE_ERROR", type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters" } } };
    expect(await thrown(forhu("POST", "/refunds", { tenant: "uk", body: {} }))).to.be.instanceOf(Stripe.errors.StripeIdempotencyError);
  });

  it("reports forhu-payment's own refusals as a ForhuPaymentError that never reached Stripe", async () => {
    answer = { status: 400, body: { error: { message: "Send the Forhu-Tenant header: one of kr, ph, uk", code: "TENANT_REQUIRED" } } };
    const err = await thrown(forhu("POST", "/checkout/sessions", { tenant: "kr", body: {} }));
    expect(err).to.be.instanceOf(ForhuPaymentError);
    expect(err.statusCode).to.equal(502);
    expect(err.forhuCode).to.equal("TENANT_REQUIRED");
    expect(err.retryable).to.equal(false);
    expect(stripeRefused(err)).to.equal(true);
  });

  it("treats no answer, or forhu-payment failing, as 'may have gone through'", async () => {
    answer = new TypeError("fetch failed");
    const down = await thrown(forhu("POST", "/checkout/sessions", { tenant: "kr", body: {} }));
    expect(down).to.be.instanceOf(Stripe.errors.StripeConnectionError);
    expect(stripeRefused(down)).to.equal(false);

    answer = { status: 503, body: { error: { message: "Internal server error", code: "INTERNAL" } } };
    const failing = await thrown(forhu("POST", "/checkout/sessions", { tenant: "kr", body: {} }));
    expect(failing).to.be.instanceOf(ForhuPaymentError);
    expect(failing.retryable).to.equal(true);
    expect(stripeRefused(failing)).to.equal(false);
  });

  it("refuses to call when forhu-payment isn't configured", async () => {
    forhuPaymentTransport.apiKey = undefined;
    const err = await thrown(forhu("GET", "/me", { tenant: "uk" }));
    expect(err.statusCode).to.equal(500);
    expect(err.code).to.equal("FORHU_PAYMENT_NOT_CONFIGURED");
    expect(calls).to.have.length(0);
  });

  it("returns each account's publishable key from /v1/me, asking once", async () => {
    answer = {
      status: 200,
      body: {
        project: { slug: "ilovelawyer" },
        tenants: [
          { code: "kr", stripe_publishable_key: "pk_test_kr" },
          { code: "uk", stripe_publishable_key: "pk_test_uk" },
          { code: "ph", stripe_publishable_key: null },
        ],
      },
    };
    expect(await publishableKeyFor("kr")).to.equal("pk_test_kr");
    expect(await publishableKeyFor("uk")).to.equal("pk_test_uk");
    expect(calls).to.have.length(1);
    expect(calls[0].url).to.equal("http://forhu.test/v1/me");
    const missing = await thrown(publishableKeyFor("ph"));
    expect(missing.code).to.equal("FORHU_PAYMENT_NOT_CONFIGURED");
  });
});
