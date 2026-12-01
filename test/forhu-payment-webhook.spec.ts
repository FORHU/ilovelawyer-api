/** POST /api/webhooks/forhu-payment (ForhuPaymentWebhookCtrl): forhu-payment's signed deliveries of
 * Stripe events reach the same StripeWebhookSvc.handle as Stripe's own webhook, and anything unsigned,
 * forged or replayed is refused before it's read. StripeWebhookSvc.handle is monkeypatched, so no
 * database is touched. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import type Stripe from "stripe";
import app from "../src/app";
import StripeWebhookSvc from "../src/services/stripe-webhook.service";
import { forhuPaymentTransport, signForhuCallback, verifyForhuSignature } from "../src/payments/forhu-payment";

const SECRET = "fpwhsec_test_callback_secret";

function forhuEvent(overrides: Record<string, unknown> = {}) {
  return {
    object: "forhu.event",
    delivery_id: "d1",
    project: "ilovelawyer",
    tenant: "kr",
    tenant_slug: "ilovelawyer-kr-test",
    mode: "test",
    source: "platform",
    stripe_event: { id: "evt_1", object: "event", type: "checkout.session.completed", livemode: false, data: { object: { id: "cs_test_1" } } },
    ...overrides,
  };
}

function deliver(body: object | string, signature?: string) {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  return request(app)
    .post("/api/webhooks/forhu-payment")
    .set("content-type", "application/json")
    .set("forhu-signature", signature ?? signForhuCallback(raw, SECRET))
    .send(raw);
}

describe("POST /api/webhooks/forhu-payment", () => {
  let savedSecret: string | undefined;
  let savedHandle: typeof StripeWebhookSvc.handle;
  let savedHandleConnect: typeof StripeWebhookSvc.handleConnect;
  let handled: Stripe.Event[];
  let connected: Stripe.Event[];
  let duplicate: boolean;

  beforeEach(() => {
    savedSecret = forhuPaymentTransport.callbackSecret;
    savedHandle = StripeWebhookSvc.handle;
    savedHandleConnect = StripeWebhookSvc.handleConnect;
    forhuPaymentTransport.callbackSecret = SECRET;
    handled = [];
    connected = [];
    duplicate = false;
    StripeWebhookSvc.handle = async (event) => {
      handled.push(event);
      return { duplicate };
    };
    StripeWebhookSvc.handleConnect = async (event) => {
      connected.push(event);
      return { duplicate };
    };
  });
  afterEach(() => {
    forhuPaymentTransport.callbackSecret = savedSecret;
    StripeWebhookSvc.handle = savedHandle;
    StripeWebhookSvc.handleConnect = savedHandleConnect;
  });

  it("hands a signed event's Stripe event to the billing webhook, unchanged", async () => {
    const res = await deliver(forhuEvent());
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ received: true, duplicate: false });
    expect(handled).to.have.length(1);
    expect(handled[0]).to.deep.equal(forhuEvent().stripe_event);
  });

  it("answers 200 duplicate for an event already handled (a redelivery)", async () => {
    duplicate = true;
    const res = await deliver(forhuEvent());
    expect(res.status).to.equal(200);
    expect(res.body.duplicate).to.equal(true);
  });

  it("refuses a missing, forged or replayed signature before reading the event", async () => {
    const raw = JSON.stringify(forhuEvent());
    const old = Math.floor(Date.now() / 1000) - 600;
    for (const signature of ["", signForhuCallback(raw, "fpwhsec_someone_else"), signForhuCallback(raw, SECRET, old), "t=1,v1=nothex"]) {
      const res = await deliver(raw, signature);
      expect(res.status, signature).to.equal(400);
      expect(res.body.code).to.equal("FORHU_SIGNATURE_INVALID");
    }
    // A body changed after signing.
    const tampered = await deliver(JSON.stringify(forhuEvent({ tenant: "uk" })), signForhuCallback(raw, SECRET));
    expect(tampered.status).to.equal(400);
    expect(handled).to.have.length(0);
  });

  it("refuses a signed body that isn't a forhu-payment event", async () => {
    const res = await deliver({ hello: "world" });
    expect(res.status).to.equal(400);
    expect(res.body.code).to.equal("INVALID_FORHU_EVENT");
    expect(handled).to.have.length(0);
  });

  it("hands a Connect event (a lawyer's payout account) to the wallet, not the billing services", async () => {
    const payout = { id: "evt_po", object: "event", type: "payout.paid", account: "acct_lawyer", livemode: false, data: { object: { id: "po_1" } } };
    const res = await deliver(forhuEvent({ source: "connect", stripe_event: payout }));
    expect(res.status).to.equal(200);
    expect(res.body).to.deep.equal({ received: true, duplicate: false });
    expect(connected).to.deep.equal([payout]);
    expect(handled).to.have.length(0);
  });

  it("refuses an event from a source it doesn't know", async () => {
    const res = await deliver(forhuEvent({ source: "elsewhere" }));
    expect(res.status).to.equal(400);
    expect(res.body.code).to.equal("INVALID_FORHU_EVENT");
    expect(handled).to.have.length(0);
    expect(connected).to.have.length(0);
  });

  it("answers 500 when the billing code fails, so forhu-payment retries", async () => {
    StripeWebhookSvc.handle = async () => {
      throw new Error("database unavailable");
    };
    const res = await deliver(forhuEvent());
    expect(res.status).to.equal(500);
  });

  it("answers 500 when no callback secret is set on this server", async () => {
    forhuPaymentTransport.callbackSecret = undefined;
    const res = await deliver(forhuEvent());
    expect(res.status).to.equal(500);
    expect(res.body.code).to.equal("FORHU_PAYMENT_NOT_CONFIGURED");
  });
});

describe("verifyForhuSignature", () => {
  it("accepts what forhu-payment signs, within five minutes either way", () => {
    const now = 1_800_000_000;
    expect(verifyForhuSignature("{}", signForhuCallback("{}", SECRET, now - 299), SECRET, now)).to.equal(true);
    expect(verifyForhuSignature("{}", signForhuCallback("{}", SECRET, now + 299), SECRET, now)).to.equal(true);
    expect(verifyForhuSignature("{}", signForhuCallback("{}", SECRET, now - 301), SECRET, now)).to.equal(false);
  });
});
