/** The engagement's AI budget meter and the block on further AI work once it's spent (#515):
 * GET /client-requests/:id/ai-budget, and the 403 ENGAGEMENT_AI_BUDGET_SPENT a write that would
 * start AI work gets once the lawyer's own seeded Case for the engagement (the engaged claim's
 * lawyerCaseId, made when the client's payment engaged it) has used it all. Through the real routes
 * against the real database. "Copy to my workspace" is retired, so the budget no longer meters a
 * workspace copy. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import legacyQuoteApp, { useHistoricalUkPaymentPolicy } from "./support/legacy-quote-app";
import prisma from "../src/lib/prisma";
import { sentQuotation, cleanQuotationMoney } from "./support/quotation-fixture";
import { givePracticeArea } from "./support/practice-area-fixture";
import loginToken from "../src/utils/loginToken";
import { accountSpendLimit } from "../src/middleware/account-spend-limit.middleware";
import EngagementAiBudgetSvc from "../src/services/engagement-ai-budget.service";
import { ENGAGEMENT_AI_BUDGET_GBP_PER_USD, ENGAGEMENT_AI_BUDGET_INCLUDED_USD } from "../src/config";
import { setOrganizationCardProvider, type CardChargeRequest, type CardChargeResult, type HostedOrganizationCardProvider } from "../src/payments/organization-card-provider";

const INCLUDED_MINOR = Math.round(ENGAGEMENT_AI_BUDGET_INCLUDED_USD * ENGAGEMENT_AI_BUDGET_GBP_PER_USD * 100);

describe("engagement AI budget", () => {
  useHistoricalUkPaymentPolicy();
  const lawyerId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const caseId = crypto.randomUUID();
  let requestId: string;
  let lawyerCaseId: string;

  const fakeStripe: HostedOrganizationCardProvider = {
    name: "STRIPE",
    mode: "hosted",
    async startSetup() {
      throw new Error("not used");
    },
    async completedSetup() {
      return null;
    },
    async makeDefault() {},
    async charge(req: CardChargeRequest): Promise<CardChargeResult> {
      return { status: "SUCCEEDED", paymentIntentId: `pi_${req.attempt}`, receiptUrl: "https://pay.stripe.com/receipts/x", failureReason: null };
    },
    async chargeStatus() {
      return { status: "PENDING", paymentIntentId: null, receiptUrl: null, failureReason: null };
    },
    async refund() {
      throw new Error("not used");
    },
  };

  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLawyer = { ...auth(lawyerId), "X-Organization-Id": orgId };
  const confirm = () => request(legacyQuoteApp).post(`/api/client/lawyer-requests/${requestId}/confirm`).set(auth(clientId)).send({ disclosureAcknowledged: true });
  const aiBudget = () => request(app).get(`/api/client-requests/${requestId}/ai-budget`).set(asLawyer);

  const spend = async (caseIdToSpend: string, usd: number) =>
    prisma.llmUsage.create({
      data: { provider: "OPENAI", feature: "chat", source: "ESTIMATED", inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCostUsd: usd, caseId: caseIdToSpend },
    });

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    // Every real tenant-scoped LAWYER has a PaymentPlan tier (migration backfill, or assigned at
    // signup) — a tenant-scoped lawyer with no tier is now locked (AccountLimitsSvc treats it as
    // unsubscribed/canceled), so this fixture gets the tenant's own Standard tier to match.
    const standardPlan = await prisma.paymentPlan.findFirstOrThrow({ where: { tenantId: tenant.id, planType: "B2B_SUBSCRIPTION", code: "standard" } });
    await prisma.user.createMany({
      data: [
        { id: lawyerId, email: `budget-lawyer-${lawyerId}@example.com`, username: `budget-lawyer-${lawyerId}`, name: "Lena Lawyer", role: "LAWYER", tenantId: tenant.id, paymentPlanId: standardPlan.id },
        { id: clientId, email: `budget-client-${clientId}@example.com`, username: `budget-client-${clientId}`, name: "Clara Client", role: "USER", tenantId: tenant.id },
      ],
    });
    await prisma.organization.create({
      data: { id: orgId, name: "Lena Law LLP", slug: `budget-${orgId}`, tenantId: tenant.id, createdById: lawyerId, members: { create: { userId: lawyerId, role: "OWNER", status: "ACCEPTED" } } },
    });
    await prisma.lawyerClientProfile.create({
      data: { userId: lawyerId, acceptingRequests: true, verificationStatus: "VERIFIED", verifiedAt: new Date() },
    });
    await givePracticeArea([lawyerId]);
    await prisma.lawyerUkRegistration.create({ data: { userId: lawyerId, regulator: "SRA", registrationNumber: "999", qualifiedJurisdictions: ["England and Wales"] } });
    await prisma.case.create({ data: { id: caseId, userId: clientId, caseName: "Budget test case", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
    await prisma.organizationBilling.create({ data: { organizationId: orgId, provider: "STRIPE", customerId: "cus_budget", paymentMethodId: "stripe_pm_budget", brand: "visa", last4: "4242" } });
  });

  after(async () => {
    await cleanQuotationMoney({ organizationIds: [orgId] }, [clientId]);
    await prisma.llmUsage.deleteMany({ where: { OR: [{ caseId }, { caseId: lawyerCaseId }] } });
    await prisma.organizationCharge.deleteMany({ where: { organizationId: orgId } });
    await prisma.clientRequest.deleteMany({ where: { caseId } });
    await prisma.case.deleteMany({ where: { OR: [{ id: caseId }, { copiedFromCaseId: caseId }] } });
    await prisma.organizationBilling.deleteMany({ where: { organizationId: orgId } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: lawyerId } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: [lawyerId, clientId] } } });
    await prisma.organization.deleteMany({ where: { OR: [{ id: orgId }, { createdById: clientId }] } });
    await prisma.user.deleteMany({ where: { id: { in: [lawyerId, clientId] } } });
  });

  beforeEach(async () => {
    setOrganizationCardProvider(fakeStripe);
    await prisma.llmUsage.deleteMany({ where: { OR: [{ caseId }, { caseId: lawyerCaseId ?? "none" }] } });
    await prisma.organizationCharge.deleteMany({ where: { organizationId: orgId } });
    await prisma.clientRequest.deleteMany({ where: { caseId } });

    const now = new Date();
    const row = await prisma.clientRequest.create({
      data: { caseId, clientId, consentVersion: "test", consentAcceptedAt: now, status: "ROUTED", routedAt: now, routingExpiresAt: new Date(now.getTime() + 48 * 3_600_000), pickByAt: new Date(now.getTime() + 7 * 86_400_000) },
    });
    requestId = row.id;
    const claim = await prisma.clientRequestClaim.create({
      data: { requestId, lawyerId, organizationId: orgId, claimedAt: now, expiresAt: new Date(now.getTime() + 86_400_000), quoteType: "FIXED_FEE", quoteAmountMinor: 75000, quoteCurrency: "GBP", quoteMessage: "Fixed fee.", quotedAt: now },
    });
    const quotation = await sentQuotation(claim);
    await confirm().expect(200);
    // The client pays the quote (the dummy provider): that engages the request.
    await request(app).post(`/api/client/lawyer-requests/${requestId}/quotations/${quotation.id}/payment`).set(auth(clientId)).send({}).expect(200);
    // Engaging seeded the lawyer their own Case (the claim's lawyerCaseId): what the budget meters.
    lawyerCaseId = (await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: claim.id } })).lawyerCaseId!;
  });

  describe("GET /client-requests/:id/ai-budget", () => {
    it("starts OK, fully included, before any AI use", async () => {
      const { body } = await aiBudget().expect(200);
      expect(body.included).to.deep.equal({ amountMinor: INCLUDED_MINOR, currency: "GBP" });
      expect(body.used).to.deep.equal({ amountMinor: 0, currency: "GBP" });
      expect(body.remaining).to.deep.equal({ amountMinor: INCLUDED_MINOR, currency: "GBP" });
      expect(body.state).to.equal("OK");
    });

    it("attributes usage on the lawyer's own seeded Case, not the client's own case", async () => {
      await spend(caseId, 100); // on the client's case, never AI'd on; shouldn't count
      await spend(lawyerCaseId, ENGAGEMENT_AI_BUDGET_INCLUDED_USD * 0.5);

      const { body } = await aiBudget().expect(200);
      expect(body.used.amountMinor).to.equal(Math.round(ENGAGEMENT_AI_BUDGET_INCLUDED_USD * 0.5 * ENGAGEMENT_AI_BUDGET_GBP_PER_USD * 100));
      expect(body.state).to.equal("OK");
    });

    it("shows WARNING at 80% and EXHAUSTED at 100%", async () => {
      await spend(lawyerCaseId, ENGAGEMENT_AI_BUDGET_INCLUDED_USD * 0.8);
      expect((await aiBudget().expect(200)).body.state).to.equal("WARNING");

      await spend(lawyerCaseId, ENGAGEMENT_AI_BUDGET_INCLUDED_USD * 0.2);
      expect((await aiBudget().expect(200)).body.state).to.equal("EXHAUSTED");
    });

    it("refuses anyone but the engaged lawyer", async () => {
      await request(app).get(`/api/client-requests/${requestId}/ai-budget`).expect(401);
    });
  });

  // The route-level block (accountSpendLimit, mounted on /my-cases) is exercised directly here, the
  // same way AccountLimitsSvc's own block is tested in account-limits.spec.ts — a real document
  // upload would also exercise S3 and extraction, neither of which this is about. lawyerId is a
  // real LAWYER on the tenant's Standard tier with no spend recorded, so
  // AccountLimitsSvc.assertAccountHasBudget resolves under budget without needing its own stub —
  // only EngagementAiBudgetSvc is under test here.
  describe("the route-level block on further AI work", () => {
    let restore: () => void;
    afterEach(() => restore?.());

    const next = () => new Promise<unknown>((resolve) => {
      const req = { path: `/${lawyerCaseId}/documents`, method: "POST", user: { userId: lawyerId } } as any;
      accountSpendLimit(req, {} as any, resolve);
    });

    it("lets a write through while there's budget left", async () => {
      const stash = EngagementAiBudgetSvc.assertHasBudget;
      restore = () => (EngagementAiBudgetSvc.assertHasBudget = stash);
      EngagementAiBudgetSvc.assertHasBudget = async () => {};
      expect(await next()).to.equal(undefined);
    });

    // The real EngagementAiBudgetSvc this time, metering the seeded Case end to end: the lookup
    // goes through ClientRequestClaim.lawyerCaseId, not the retired copy's ClientRequest.copyCaseId.
    it("refuses AI work on the lawyer's seeded Case once its budget is spent, and only then", async () => {
      expect(await next()).to.equal(undefined);
      await spend(lawyerCaseId, ENGAGEMENT_AI_BUDGET_INCLUDED_USD);
      const refusal = (await next()) as { statusCode?: number; code?: string };
      expect(refusal).to.include({ statusCode: 403, code: "ENGAGEMENT_AI_BUDGET_SPENT" });
    });

    it("passes the 403 ENGAGEMENT_AI_BUDGET_SPENT refusal on to next()", async () => {
      const stash = EngagementAiBudgetSvc.assertHasBudget;
      restore = () => (EngagementAiBudgetSvc.assertHasBudget = stash);
      const refusal = Object.assign(new Error("spent"), { statusCode: 403, code: "ENGAGEMENT_AI_BUDGET_SPENT" });
      EngagementAiBudgetSvc.assertHasBudget = async () => {
        throw refusal;
      };
      expect(await next()).to.equal(refusal);
    });
  });
});
