/** Client quotation payments and lawyers' payouts through forhu-payment. Each runs on the Stripe
 * account it's given (the payment's or the wallet's stripeTenant), so a PH client's money and the PH
 * lawyer's payout share the PH account. The real Stripe providers talk to a fake forhu-payment. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { stripeQuotationPaymentProvider } from "../src/payments/quotation-payment-provider";
import { stripePayoutProvider } from "../src/payments/payout-provider";
import { clearForhuPaymentCache, forhuPaymentTransport } from "../src/payments/forhu-payment";

type Call = { method: string; path: string; tenant: string; body?: any; idempotencyKey?: string; stripeAccount?: string };

describe("Quotation payments and payouts through forhu-payment", () => {
  let savedTransport: typeof forhuPaymentTransport;
  let calls: Call[];
  let answers: Record<string, { status: number; body: unknown }>;

  const json = (status: number, payload: unknown) => new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });

  async function fakeForhu(url: string, init: RequestInit): Promise<Response> {
    const headers = init.headers as Record<string, string>;
    const path = url.replace("http://forhu.test/v1", "").split("?")[0];
    calls.push({
      method: init.method!,
      path,
      tenant: headers["forhu-tenant"],
      body: init.body ? JSON.parse(init.body as string) : undefined,
      idempotencyKey: headers["idempotency-key"],
      stripeAccount: headers["stripe-account"],
    });
    if (path === "/me") {
      return json(200, { tenants: [{ code: "uk", stripe_publishable_key: "pk_test_uk" }, { code: "ph", stripe_publishable_key: "pk_test_ph" }] });
    }
    const answer = answers[`${init.method} ${path}`];
    return answer ? json(answer.status, answer.body) : json(404, { error: { code: "NOT_FOUND", message: `no ${init.method} ${path}` } });
  }

  beforeEach(() => {
    savedTransport = { ...forhuPaymentTransport };
    Object.assign(forhuPaymentTransport, { baseUrl: "http://forhu.test", apiKey: "fp_test_abcdefgh_secretsecretsecretsecret", fetch: fakeForhu });
    clearForhuPaymentCache();
    calls = [];
    answers = {};
  });
  afterEach(() => Object.assign(forhuPaymentTransport, savedTransport));

  const stripeCalls = () => calls.filter((c) => c.path !== "/me");

  describe("a client paying a lawyer's quote", () => {
    it("makes the PaymentIntent on the payment's account, opened with its key", async () => {
      answers["POST /payment-intents"] = { status: 200, body: { id: "pi_q1", object: "payment_intent", status: "requires_payment_method", client_secret: "pi_q1_secret" } };
      const intent = await stripeQuotationPaymentProvider.createIntent({
        paymentId: "qp1",
        quotationId: "q1",
        requestId: "req1",
        clientId: "c1",
        amountMinor: 25_000,
        currency: "GBP",
        stripeTenant: "uk",
        description: "Consultation",
        customerEmail: "client@example.com",
      });

      expect(intent).to.deep.equal({ paymentIntentId: "pi_q1", clientSecret: "pi_q1_secret", publishableKey: "pk_test_uk" });
      const [create] = stripeCalls();
      expect(create).to.include({ method: "POST", path: "/payment-intents", tenant: "uk", idempotencyKey: "quotation-payment-qp1" });
      expect(create.body).to.include({ amount: 25_000, currency: "gbp", transfer_group: "req1", receipt_email: "client@example.com" });
      expect(create.body.metadata).to.include({ purpose: "quotation_payment", paymentId: "qp1" });
    });

    it("takes a PH client's payment on the PH account, with the PH key", async () => {
      answers["POST /payment-intents"] = { status: 200, body: { id: "pi_ph", object: "payment_intent", status: "requires_payment_method", client_secret: "pi_ph_secret" } };
      const intent = await stripeQuotationPaymentProvider.createIntent({
        paymentId: "qp2",
        quotationId: "q2",
        requestId: "req2",
        clientId: "c2",
        amountMinor: 500_000,
        currency: "PHP",
        stripeTenant: "ph",
        description: "Consultation",
        customerEmail: null,
      });
      expect(intent.publishableKey).to.equal("pk_test_ph");
      expect(stripeCalls()[0]).to.include({ path: "/payment-intents", tenant: "ph" });
      expect(stripeCalls()[0].body).to.include({ currency: "php" });

      answers["GET /payment-intents/pi_ph"] = { status: 200, body: { id: "pi_ph", object: "payment_intent", status: "succeeded" } };
      expect(await stripeQuotationPaymentProvider.status("pi_ph", "ph")).to.include({ status: "SUCCEEDED" });
      expect(stripeCalls()[1]).to.include({ method: "GET", path: "/payment-intents/pi_ph", tenant: "ph" });
    });

    it("reads where an intent stands when cancelling one Stripe won't cancel", async () => {
      answers["POST /payment-intents/pi_q1/cancel"] = { status: 400, body: { error: { code: "STRIPE_ERROR", type: "invalid_request_error", message: "You cannot cancel this PaymentIntent because it has a status of succeeded." } } };
      answers["GET /payment-intents/pi_q1"] = { status: 200, body: { id: "pi_q1", object: "payment_intent", status: "succeeded" } };
      expect(await stripeQuotationPaymentProvider.cancel("pi_q1", "uk")).to.include({ status: "SUCCEEDED", paymentIntentId: "pi_q1" });
      expect(stripeCalls().map((c) => [c.method, c.path, c.tenant])).to.deep.equal([
        ["POST", "/payment-intents/pi_q1/cancel", "uk"],
        ["GET", "/payment-intents/pi_q1", "uk"],
      ]);
    });

    it("refunds on the account the payment was taken on", async () => {
      answers["POST /refunds"] = { status: 200, body: { id: "re_q1", object: "refund", status: "succeeded" } };
      const result = await stripeQuotationPaymentProvider.refund({ refundId: "qr1", paymentId: "qp1", paymentIntentId: "pi_q1", amountMinor: 10_000, stripeTenant: "ph" });
      expect(result).to.include({ externalId: "re_q1", status: "SUCCEEDED" });
      expect(stripeCalls()[0]).to.include({ path: "/refunds", tenant: "ph", idempotencyKey: "quotation-refund-qr1" });
      expect(stripeCalls()[0].body).to.include({ payment_intent: "pi_q1", amount: 10_000 });
    });
  });

  describe("paying a lawyer out", () => {
    it("makes the lawyer's Connect account and its onboarding link on the wallet's account", async () => {
      answers["POST /accounts"] = { status: 200, body: { id: "acct_l1", object: "account", payouts_enabled: false, details_submitted: false } };
      answers["POST /account-links"] = { status: 200, body: { object: "account_link", url: "https://connect.stripe.com/setup/e/acct_l1" } };

      expect(await stripePayoutProvider.createAccount({ walletId: "w1", ownerType: "USER", ownerId: "u1", stripeTenant: "ph", email: "lawyer@example.com", name: "Jo Lawyer" })).to.deep.equal({
        accountId: "acct_l1",
        payoutsEnabled: false,
        detailsSubmitted: false,
      });
      expect(await stripePayoutProvider.onboardingLink("acct_l1", "https://app/return", "https://app/refresh", "ph")).to.equal("https://connect.stripe.com/setup/e/acct_l1");

      const [account, link] = stripeCalls();
      expect(account).to.include({ path: "/accounts", tenant: "ph", idempotencyKey: "wallet-account-w1" });
      expect(account.body).to.include({ type: "express", country: "GB" });
      expect(link).to.include({ path: "/account-links", tenant: "ph" });
      expect(link.body).to.include({ account: "acct_l1", type: "account_onboarding" });
    });

    it("transfers from the wallet's account balance, then pays out on the lawyer's own account", async () => {
      answers["POST /transfers"] = { status: 200, body: { id: "tr_1", object: "transfer" } };
      answers["POST /payouts"] = { status: 200, body: { id: "po_1", object: "payout", status: "pending" } };

      const result = await stripePayoutProvider.payout({ withdrawalId: "wd1", walletId: "w1", accountId: "acct_l1", stripeTenant: "uk", amountMinor: 5_000, currency: "GBP" });

      expect(result).to.deep.equal({ status: "PROCESSING", transferId: "tr_1", payoutId: "po_1", failureReason: null });
      const [transfer, payout] = stripeCalls();
      expect(transfer).to.include({ path: "/transfers", tenant: "uk", idempotencyKey: "withdrawal-transfer-wd1", stripeAccount: undefined });
      expect(transfer.body).to.include({ amount: 5_000, currency: "gbp", destination: "acct_l1" });
      expect(payout).to.include({ path: "/payouts", tenant: "uk", idempotencyKey: "withdrawal-payout-wd1", stripeAccount: "acct_l1" });
    });

    it("reverses only what's left of a transfer", async () => {
      answers["GET /transfers/tr_1"] = { status: 200, body: { id: "tr_1", object: "transfer", amount: 5_000, amount_reversed: 2_000 } };
      answers["POST /transfers/tr_1/reversals"] = { status: 200, body: { id: "trr_1", object: "transfer_reversal" } };
      await stripePayoutProvider.reverseTransfer("tr_1", 5_000, "wd1", "uk");
      const reversal = stripeCalls().find((c) => c.path === "/transfers/tr_1/reversals")!;
      expect(reversal).to.include({ tenant: "uk", idempotencyKey: "withdrawal-reversal-wd1" });
      expect(reversal.body).to.deep.equal({ amount: 3_000 });
    });
  });
});
