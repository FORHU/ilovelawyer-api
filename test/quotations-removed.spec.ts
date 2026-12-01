/** Quotes are removed: making, sending, withdrawing, accepting and rejecting one (and the older
 * confirm and decline that do the same) answer 409 QUOTATIONS_REMOVED, before the body is read, and
 * change nothing. What an already accepted quote still needs keeps working: paying it, which engages
 * the request as before. Through the real routes against the real database. Makes its own UK
 * organization, lawyer, client, case and requests, and removes them. The legacy routes the other
 * quote tests still start from are test/support/legacy-quote-app.ts. */
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { givePracticeArea } from "./support/practice-area-fixture";
import { sentQuotation, cleanQuotationMoney } from "./support/quotation-fixture";
import loginToken from "../src/utils/loginToken";

const HOUR_MS = 60 * 60 * 1000;

describe("quotations are removed", function () {
  this.timeout(20_000);
  const lawyerId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const caseId = crypto.randomUUID();
  let requestId: string;
  let claimId: string;

  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLawyer = { ...auth(lawyerId), "X-Organization-Id": orgId };
  const lawyerRoutes: [string, string][] = [
    ["post", "quote"],
    ["put", "quotation"],
    ["post", "quotation/send"],
    ["post", "quotation/withdraw"],
  ];
  const clientRoutes = (quotationId: string): [string, string][] => [
    ["post", "confirm"],
    ["post", "decline"],
    ["post", `quotations/${quotationId}/accept`],
    ["post", `quotations/${quotationId}/reject`],
  ];

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    await prisma.user.createMany({
      data: [
        { id: lawyerId, email: `removed-lawyer-${lawyerId}@example.com`, username: `removed-lawyer-${lawyerId}`, name: "Lena Lawyer", role: "LAWYER", tenantId: tenant.id },
        { id: clientId, email: `removed-client-${clientId}@example.com`, username: `removed-client-${clientId}`, name: "Clara Client", role: "USER", tenantId: tenant.id },
      ],
    });
    await prisma.organization.create({
      data: { id: orgId, name: "Lena Law LLP", slug: `removed-${orgId}`, tenantId: tenant.id, createdById: lawyerId, members: { create: { userId: lawyerId, role: "OWNER", status: "ACCEPTED" } } },
    });
    await prisma.lawyerClientProfile.create({ data: { userId: lawyerId, acceptingRequests: true, verificationStatus: "VERIFIED", verifiedAt: new Date() } });
    await givePracticeArea([lawyerId]);
    await prisma.lawyerUkRegistration.create({ data: { userId: lawyerId, regulator: "SRA", registrationNumber: "424242", qualifiedJurisdictions: ["England and Wales"] } });
    await prisma.case.create({ data: { id: caseId, userId: clientId, caseName: "Unfair dismissal", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
  });

  const clean = async () => {
    await cleanQuotationMoney({ organizationIds: [orgId] }, [clientId]);
    await prisma.case.deleteMany({ where: { copiedFromCaseId: caseId } });
    await prisma.clientRequest.deleteMany({ where: { caseId } });
    await prisma.auditEvent.deleteMany({ where: { caseId } });
    await prisma.notification.deleteMany({ where: { userId: { in: [lawyerId, clientId] } } });
  };

  after(async () => {
    await clean();
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.lawyerUkRegistration.deleteMany({ where: { userId: lawyerId } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: lawyerId } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: [lawyerId, clientId] } } });
    await prisma.organization.deleteMany({ where: { OR: [{ id: orgId }, { createdById: clientId }] } });
    await prisma.user.deleteMany({ where: { id: { in: [lawyerId, clientId] } } });
  });

  beforeEach(async () => {
    await clean();
    const now = new Date();
    const created = await prisma.clientRequest.create({
      data: { caseId, clientId, consentVersion: "test", consentAcceptedAt: now, status: "ROUTED", routedAt: now, routingExpiresAt: new Date(now.getTime() + 24 * HOUR_MS), requestedLawyerId: lawyerId, requestedOnly: true },
    });
    requestId = created.id;
    // As the lawyer app left it when it sent a quote.
    const claim = await prisma.clientRequestClaim.create({
      data: {
        requestId,
        lawyerId,
        organizationId: orgId,
        claimedAt: now,
        expiresAt: new Date(now.getTime() + 24 * HOUR_MS),
        quoteType: "FIXED_FEE",
        quoteAmountMinor: 75000,
        quoteCurrency: "GBP",
        quoteMessage: "Fixed fee.",
        quotedAt: now,
      },
    });
    claimId = claim.id;
  });

  it("the lawyer's routes answer 409 QUOTATIONS_REMOVED, even with no body, and change nothing", async () => {
    for (const [method, path] of lawyerRoutes) {
      const res = await (request(app) as any)[method](`/api/client-requests/${requestId}/${path}`).set(asLawyer).send({});
      expect(res.status, `${method} ${path}`).to.equal(409);
      expect(res.body.code, `${method} ${path}`).to.equal("QUOTATIONS_REMOVED");
    }
    expect(await prisma.quotation.count({ where: { requestId } })).to.equal(0);
    expect((await prisma.clientRequestClaim.findUniqueOrThrow({ where: { id: claimId } })).outcome).to.equal(null);
  });

  it("the client's routes answer 409 QUOTATIONS_REMOVED for a quote already sent, and it stays as it was", async () => {
    const quotation = await sentQuotation({ id: claimId, requestId, lawyerId });
    for (const [method, path] of clientRoutes(quotation.id)) {
      const res = await (request(app) as any)[method](`/api/client/lawyer-requests/${requestId}/${path}`).set(auth(clientId)).send({ disclosureAcknowledged: true });
      expect(res.status, `${method} ${path}`).to.equal(409);
      expect(res.body.code, `${method} ${path}`).to.equal("QUOTATIONS_REMOVED");
    }
    expect((await prisma.quotation.findUniqueOrThrow({ where: { id: quotation.id } })).status).to.equal("SENT");
    expect((await prisma.clientRequest.findUniqueOrThrow({ where: { id: requestId } })).status).to.equal("ROUTED");
  });

  it("refuses a new UK payment and retains both views of a previously collected payment", async () => {
    const quote = await sentQuotation({ id: claimId, requestId, lawyerId });
    const base = `/api/client/lawyer-requests/${requestId}`;
    const refusal = await request(app).post(`${base}/quotations/${quote.id}/payment`).set(auth(clientId)).send({}).expect(409);
    expect(refusal.body.code).to.equal("LAWYER_FEES_DIRECT");
    expect(await prisma.quotationPayment.count({ where: { quotationId: quote.id } })).to.equal(0);
    const now = new Date();
    await prisma.$transaction([
      prisma.quotation.update({ where: { id: quote.id }, data: { status: "PAID", paidAt: now, acceptedAt: now, acceptedAmountMinor: 10000 } }),
      prisma.clientRequestClaim.update({ where: { id: claimId }, data: { outcome: "ENGAGED", openRequestId: null } }),
      prisma.clientRequest.update({ where: { id: requestId }, data: { status: "ENGAGED", engagedAt: now } }),
      prisma.quotationPayment.create({ data: { quotationId: quote.id, requestId, clientId, amountMinor: 10000, serviceFeeMinor: 9000,
        platformFeeMinor: 1000, currency: "GBP", provider: "dummy", attempt: 1, status: "SUCCEEDED", succeededAt: now } }),
    ]);
    const client = (await request(app).get(base).set(auth(clientId)).expect(200)).body;
    const lawyer = (await request(app).get(`/api/client-requests/${requestId}`).set(asLawyer).expect(200)).body;
    const list = (await request(app).get("/api/client-requests?view=mine").set(asLawyer).expect(200)).body;
    expect(list.data.find((row: { id: string }) => row.id === requestId)?.workflow).to.equal("LEGACY");
    expect(lawyer.workflow).to.equal("LEGACY");
    expect(client.workflow).to.equal("LEGACY");
    expect(client.paysLawyerDirectly).to.equal(false);
    expect(client.refund).not.to.equal(null);
    expect(lawyer.paysLawyerDirectly).to.equal(false);
    expect(lawyer.engagement.paid).to.equal(true);
    const history = (await request(app).get(`${base}/payment`).set(auth(clientId)).expect(200)).body;
    expect(history.payment.status).to.equal("SUCCEEDED");
  });

  it("is not behind the routes that remain: approving, claiming and the payment status answer as usual", async () => {
    const res = await request(app).post(`/api/client-requests/${requestId}/approve`).set(asLawyer).send({});
    expect(res.status).to.equal(400);
    expect(res.body.code).to.not.equal("QUOTATIONS_REMOVED");
    const missing = await request(app).get(`/api/client/lawyer-requests/${crypto.randomUUID()}/payment`).set(auth(clientId));
    expect(missing.body.code).to.not.equal("QUOTATIONS_REMOVED");
  });
});
