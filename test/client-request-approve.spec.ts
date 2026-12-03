import { CLIENT_REQUEST_DIRECT_CONSENT_VERSION } from "../src/constants/client-request.constants";
/** The lawyer approves the case (POST /client-requests/:id/approve): the client chose one lawyer, the
 * lawyer accepted the request (claimed it) and ticks that they checked for a conflict; the request and
 * the claim become ENGAGED in one step, with no quotation, payment or earning. Also the direct-only
 * rules around it: a request that goes to one lawyer expires instead of going wider, and only its
 * lawyer sees it in their inbox. Through the real routes against the real database. Makes its own UK
 * organization, lawyers, client, case and requests, and removes them. Security audit rows and emails
 * are captured in memory. */
import { Prisma } from "@prisma/client";
import crypto from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { givePracticeArea } from "./support/practice-area-fixture";
import { sentQuotation } from "./support/quotation-fixture";
import loginToken from "../src/utils/loginToken";
import SecurityAuditRepo from "../src/repositories/security-audit.repository";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import ClientRequestClaimRepo from "../src/repositories/client-request-claim.repository";
import ClientRequestNotifySvc from "../src/services/client-request-notify.service";
import * as mailerModule from "../src/utils/mailer";

const HOUR_MS = 60 * 60 * 1000;

describe("the lawyer approves the case", function () {
  this.timeout(20_000);
  const lawyerId = crypto.randomUUID();
  const otherLawyerId = crypto.randomUUID();
  const clientId = crypto.randomUUID();
  const orgId = crypto.randomUUID();
  const otherOrgId = crypto.randomUUID();
  const caseId = crypto.randomUUID();
  let requestId: string;
  let auditRows: any[];
  let emails: { to: string; subject: string; text?: string }[];
  let savedAuditCreate: unknown;
  const realSendEmail = mailerModule.sendEmail;

  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLawyer = (id: string, org: string) => ({ ...auth(id), "X-Organization-Id": org });
  const claim = (id = lawyerId, org = orgId) => request(app).post(`/api/client-requests/${requestId}/claim`).set(asLawyer(id, org));
  const approve = (body: object = { noConflict: true }, id = lawyerId, org = orgId) => request(app).post(`/api/client-requests/${requestId}/approve`).set(asLawyer(id, org)).send(body);
  const lawyerView = (id = lawyerId, org = orgId) => request(app).get(`/api/client-requests/${requestId}`).set(asLawyer(id, org));
  const clientView = () => request(app).get(`/api/client/lawyer-requests/${requestId}`).set(auth(clientId));
  const row = () => prisma.clientRequest.findUniqueOrThrow({ where: { id: requestId }, include: { claims: true } });

  /** A request the client sent to `lawyer` by name: limited to them, open for their 24h. */
  async function directRequest(lawyer: string | null = lawyerId, overrides: Record<string, unknown> = {}) {
    const created = await prisma.clientRequest.create({
      data: {
        caseId,
        clientId,
        consentVersion: CLIENT_REQUEST_DIRECT_CONSENT_VERSION,
        consentAcceptedAt: new Date(),
        status: "ROUTED",
        routedAt: new Date(),
        routingExpiresAt: new Date(Date.now() + 24 * HOUR_MS),
        requestedLawyerId: lawyer,
        requestedOnly: lawyer !== null,
        brief: { summary: "Dismissed after raising a grievance.", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" },
        briefGeneratedAt: new Date(),
        ...overrides,
      },
    });
    return created.id;
  }

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    await prisma.user.createMany({
      data: [
        { id: lawyerId, email: `approve-lawyer-${lawyerId}@example.com`, username: `approve-lawyer-${lawyerId}`, name: "Lena Lawyer", role: "LAWYER", tenantId: tenant.id },
        { id: otherLawyerId, email: `approve-other-${otherLawyerId}@example.com`, username: `approve-other-${otherLawyerId}`, name: "Omar Other", role: "LAWYER", tenantId: tenant.id },
        { id: clientId, email: `approve-client-${clientId}@example.com`, username: `approve-client-${clientId}`, name: "Clara Client", role: "USER", tenantId: tenant.id },
      ],
    });
    for (const [id, owner, name] of [
      [orgId, lawyerId, "Lena Law LLP"],
      [otherOrgId, otherLawyerId, "Other Firm"],
    ] as const) {
      await prisma.organization.create({
        data: { id, name, slug: `approve-${id}`, tenantId: tenant.id, createdById: owner, members: { create: { userId: owner, role: "OWNER", status: "ACCEPTED" } } },
      });
    }
    const profile = { languages: ["English"], acceptingRequests: true, verificationStatus: "VERIFIED" as const, verifiedAt: new Date("2026-10-01T00:00:00Z") };
    await prisma.lawyerClientProfile.createMany({
      data: [
        { ...profile, userId: lawyerId, bio: "Employment law for 12 years." },
        { ...profile, userId: otherLawyerId },
      ],
    });
    await givePracticeArea([lawyerId, otherLawyerId]);
    const registration = { regulator: "SRA", qualifiedJurisdictions: ["England and Wales"] };
    await prisma.lawyerUkRegistration.createMany({
      data: [
        { ...registration, userId: lawyerId, registrationNumber: "123456" },
        { ...registration, userId: otherLawyerId, registrationNumber: "654321" },
      ],
    });
    await prisma.case.create({ data: { id: caseId, userId: clientId, caseName: "Unfair dismissal", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
  });

  const cleanRequests = async () => {
    await prisma.case.deleteMany({ where: { copiedFromCaseId: caseId } });
    await prisma.quotation.deleteMany({ where: { request: { caseId } } });
    await prisma.clientRequest.deleteMany({ where: { caseId } });
    await prisma.notification.deleteMany({ where: { userId: { in: [lawyerId, otherLawyerId, clientId] } } });
    await prisma.auditEvent.deleteMany({ where: { caseId } });
  };

  after(async () => {
    await cleanRequests();
    await prisma.auditEvent.deleteMany({ where: { caseId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.lawyerUkRegistration.deleteMany({ where: { userId: { in: [lawyerId, otherLawyerId] } } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: { in: [lawyerId, otherLawyerId] } } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: [lawyerId, otherLawyerId, clientId] } } });
    await prisma.organization.deleteMany({ where: { OR: [{ id: { in: [orgId, otherOrgId] } }, { createdById: clientId }] } });
    await prisma.user.deleteMany({ where: { id: { in: [lawyerId, otherLawyerId, clientId] } } });
  });

  beforeEach(async () => {
    await cleanRequests();
    requestId = await directRequest();
    auditRows = [];
    emails = [];
    savedAuditCreate = (SecurityAuditRepo as any).create;
    (SecurityAuditRepo as any).create = async (data: object) => {
      auditRows.push(data);
      return { id: "row", createdAt: new Date(), ...data };
    };
    (mailerModule as unknown as { sendEmail: unknown }).sendEmail = async (mail: { to: string; subject: string; text?: string }) => {
      emails.push(mail);
      return "sent";
    };
  });

  afterEach(() => {
    (SecurityAuditRepo as any).create = savedAuditCreate;
    (mailerModule as unknown as { sendEmail: unknown }).sendEmail = realSendEmail;
  });

  describe("approve", () => {
    it("engages the request with no quotation, payment or earning, and gives the lawyer their own Case", async () => {
      await claim().expect(200);
      const { body } = await approve().expect(200);
      const list = (await request(app).get("/api/client-requests?view=mine").set(asLawyer(lawyerId, orgId)).expect(200)).body;
      expect(list.data.find((r: { id: string }) => r.id === requestId)?.workflow).to.equal("DIRECT");
      expect(body.workflow).to.equal("DIRECT");
      expect(body.status).to.equal("ENGAGED");
      expect(body.engagement).to.not.equal(null);
      expect(body.engagement.lawyerCaseId).to.be.a("string");

      const after = await row();
      expect(after.status).to.equal("ENGAGED");
      expect(after.engagedAt).to.be.instanceOf(Date);
      expect(after.claims[0]).to.deep.include({ outcome: "ENGAGED", openRequestId: null });
      expect(await prisma.quotation.count({ where: { requestId } })).to.equal(0);
      expect(await prisma.quotationPayment.count({ where: { requestId } })).to.equal(0);
      expect(await prisma.earning.count({ where: { requestId } })).to.equal(0);
      expect(await prisma.case.count({ where: { id: body.engagement.lawyerCaseId, copiedFromCaseId: caseId } })).to.equal(1);
    });

    it("tells the client, in the bell and by email, and shows them ENGAGED", async () => {
      await claim().expect(200);
      await approve().expect(200);
      const bells = await prisma.notification.findMany({ where: { userId: clientId } });
      expect(bells.map((b) => b.title)).to.deep.equal(["Lena Lawyer approved your case"]);
      expect(bells[0]!.link).to.equal(`/cases/${caseId}`);
      expect(emails).to.have.length(1);
      expect(emails[0]).to.deep.include({ to: `approve-client-${clientId}@example.com`, subject: "Lena Lawyer approved your case" });
      expect(JSON.stringify(emails[0])).to.not.match(/quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|\bpay (them )?(here|on ilovelawyer)|up to (3|three)|other matching lawyers|goes? (back )?to other lawyers|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|referral fee/i);
      expect((await clientView().expect(200)).body.status).to.equal("ENGAGED");
    });

    it("records the conflict tick in the audit log, with who approved, and nowhere else", async () => {
      await claim().expect(200);
      await approve().expect(200);
      const approved = auditRows.filter((r) => r.action === "client_request.approved");
      expect(approved).to.have.length(1);
      expect(approved[0]).to.deep.include({ actorId: lawyerId, organizationId: orgId, targetType: "case", targetId: caseId, caseId });
      expect(approved[0].payload).to.deep.equal({ requestId, claimId: (await row()).claims[0]!.id, noConflictConfirmed: true });
      const feed = await prisma.auditEvent.findMany({ where: { caseId, action: { in: ["client_request.approved", "client_request.engaged"] } } });
      expect(feed.map((f) => f.action).sort()).to.deep.equal(["client_request.approved", "client_request.engaged"]);
      // Nothing about the tick lands on the request or its claim.
      expect(JSON.stringify(await row())).to.not.include("noConflict");
    });

    it("needs the conflict tick: without it nothing changes", async () => {
      await claim().expect(200);
      expect((await approve({}).expect(400)).body.code).to.equal("CONFLICT_CHECK_REQUIRED");
      expect((await approve({ noConflict: false }).expect(400)).body.code).to.equal("CONFLICT_CHECK_REQUIRED");
      const after = await row();
      expect(after.status).to.equal("ROUTED");
      expect(after.claims[0]!.outcome).to.equal(null);
      expect(auditRows.filter((r) => r.action === "client_request.approved")).to.have.length(0);
    });

    it("needs the lawyer to have accepted the request first: until then they hold nothing to approve", async () => {
      await approve().expect(404);
      expect((await row()).status).to.equal("ROUTED");
    });

    it("is refused once the 24h hold is over, even before the sweep lapses it", async () => {
      await claim().expect(200);
      await prisma.clientRequestClaim.updateMany({ where: { requestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await approve().expect(409);
      expect(res.body.code).to.equal("CLAIM_EXPIRED");
      expect((await row()).status).to.equal("ROUTED");
    });

    it("doesn't let a lawyer the client didn't choose accept the request, so they never see the names", async () => {
      // Matching already hides a direct request from every other lawyer: 404, as for one that doesn't exist.
      await claim(otherLawyerId, otherOrgId).expect(404);
      expect((await row()).claims).to.have.length(0);
      await request(app).get(`/api/client-requests/${requestId}/parties`).set(asLawyer(otherLawyerId, otherOrgId)).expect(404);
    });

    it("refuses to let any lawyer accept a request that wasn't sent to a lawyer by name (one from before)", async () => {
      requestId = await directRequest(null, { routingExpiresAt: new Date(Date.now() + 47 * HOUR_MS) });
      await claim().expect(403);
      await claim(otherLawyerId, otherOrgId).expect(403);
      expect((await row()).claims).to.have.length(0);
    });

    it("is a 404 for a lawyer who never held the request, and for a lawyer the client didn't choose", async () => {
      await claim().expect(200);
      await approve({ noConflict: true }, otherLawyerId, otherOrgId).expect(404);
      expect((await row()).status).to.equal("ROUTED");
    });

    it("is refused on a request that wasn't sent to this lawyer alone (one from before)", async () => {
      await prisma.clientRequest.delete({ where: { id: requestId } });
      requestId = await directRequest(null, { routingExpiresAt: new Date(Date.now() + 47 * HOUR_MS) });
      // Nobody can join one over the route any more; a lawyer who held it before the change still does.
      await prisma.clientRequestClaim.create({ data: { requestId, lawyerId, organizationId: orgId, claimedAt: new Date(), expiresAt: new Date(Date.now() + HOUR_MS) } });
      const res = await approve().expect(409);
      expect(res.body.code).to.equal("DIRECT_ONLY");
      const after = await row();
      expect(after.status).to.equal("ROUTED");
      expect(after.claims[0]!.outcome).to.equal(null);
    });

    it("keeps the conflict tick in the same transaction: if the case-feed record can't be written, nothing is approved", async () => {
      await claim().expect(200);
      // A trigger that refuses the approved row, standing in for any failed write of it.
      await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION pixel_refuse_approved() RETURNS trigger AS $$ BEGIN IF NEW.action = 'client_request.approved' AND NEW."caseId" = '${caseId}' THEN RAISE EXCEPTION 'audit refused'; END IF; RETURN NEW; END; $$ LANGUAGE plpgsql`);
      await prisma.$executeRawUnsafe(`CREATE TRIGGER pixel_refuse_approved BEFORE INSERT ON "AuditEvent" FOR EACH ROW EXECUTE FUNCTION pixel_refuse_approved()`);
      try {
        await approve().expect(500);
      } finally {
        await prisma.$executeRawUnsafe(`DROP TRIGGER IF EXISTS pixel_refuse_approved ON "AuditEvent"`);
        await prisma.$executeRawUnsafe(`DROP FUNCTION IF EXISTS pixel_refuse_approved()`);
      }
      const after = await row();
      expect(after.status).to.equal("ROUTED");
      expect(after.claims[0]!.outcome).to.equal(null);
      expect(await prisma.case.count({ where: { copiedFromCaseId: caseId } })).to.equal(0);
      expect(emails).to.have.length(0);
      // Nothing was lost: with the write working again, the same approval goes through with its record.
      await approve().expect(200);
      expect(await prisma.auditEvent.count({ where: { caseId, action: "client_request.approved" } })).to.equal(1);
    });

    it("still seeds the case when the security audit write fails (it logs and never throws), the case-feed record being already saved", async () => {
      await claim().expect(200);
      (SecurityAuditRepo as any).create = async () => {
        throw new Error("audit store down");
      };
      await approve().expect(200);
      expect(await prisma.case.count({ where: { copiedFromCaseId: caseId } })).to.equal(1);
      expect(await prisma.auditEvent.count({ where: { caseId, action: "client_request.approved" } })).to.equal(1);
    });

    it("is refused while a quote from before is still live on the request, so there are never two ways to engage", async () => {
      await claim().expect(200);
      const claimRow = (await row()).claims[0]!;
      await sentQuotation(claimRow);
      const res = await approve().expect(409);
      expect(res.body.code).to.equal("HAS_OPEN_QUOTE");
      expect((await row()).status).to.equal("ROUTED");
    });

    it("lets exactly one of two approvals at once through", async () => {
      await claim().expect(200);
      const results = await Promise.all([approve(), approve()]);
      expect(results.map((r) => r.status).sort()).to.deep.equal([200, 409]);
      expect(await prisma.case.count({ where: { copiedFromCaseId: caseId } })).to.equal(1);
      expect((await prisma.notification.findMany({ where: { userId: clientId } })).length).to.equal(1);
    });

    it("works on to the end with no payment: the lawyer says the work is finished, the client confirms, then rates", async () => {
      await claim().expect(200);
      await approve().expect(200);
      await request(app).post(`/api/client-requests/${requestId}/close`).set(asLawyer(lawyerId, orgId)).send({ outcome: "WORK_FINISHED" }).expect(200);
      await request(app).post(`/api/client/lawyer-requests/${requestId}/completion/confirm`).set(auth(clientId)).send({}).expect(200);
      expect((await row()).status).to.equal("CLOSED");
      expect(await prisma.quotationPayment.count({ where: { requestId } })).to.equal(0);
      expect(await prisma.earning.count({ where: { requestId } })).to.equal(0);
      await request(app).post(`/api/client/lawyer-requests/${requestId}/feedback`).set(auth(clientId)).send({ rating: 5 }).expect(201);
    });
  });

  describe("a request that goes to one lawyer", () => {
    const now = () => new Date();

    it("is in that lawyer's inbox only", async () => {
      expect((await ClientRequestRepo.listRoutedFor(lawyerId, "UK", now())).map((r) => r.id)).to.deep.equal([requestId]);
      expect((await ClientRequestRepo.listRoutedFor(otherLawyerId, "UK", now())).map((r) => r.id)).to.deep.equal([]);
      expect(await ClientRequestRepo.listRoutedFor(lawyerId, "KR", now())).to.have.length(0);
    });

    // #1054: a client from before sites has no tenant; it is a UK client, as everywhere else.
    it("is in the inbox when its client is a UK client from before sites, with no site of their own", async () => {
      await prisma.user.update({ where: { id: clientId }, data: { tenantId: null } });
      try {
        expect((await ClientRequestRepo.listRoutedFor(lawyerId, "UK", now())).map((r) => r.id)).to.deep.equal([requestId]);
        expect(await ClientRequestRepo.listRoutedFor(lawyerId, "KR", now())).to.have.length(0);
        await request(app).get("/api/client-requests?view=inbox&page=1&limit=10").set(asLawyer(lawyerId, orgId)).expect(200)
          .then((res) => expect(res.body.data.map((r: { id: string }) => r.id)).to.deep.equal([requestId]));
      } finally {
        const tenant = await prisma.tenant.findUniqueOrThrow({ where: { code: "UK" } });
        await prisma.user.update({ where: { id: clientId }, data: { tenantId: tenant.id } });
      }
    });

    it("is not in the inbox until it has a brief for the lawyer to read", async () => {
      await prisma.clientRequest.update({ where: { id: requestId }, data: { brief: Prisma.DbNull, briefGeneratedAt: null } });
      expect(await ClientRequestRepo.listRoutedFor(lawyerId, "UK", now())).to.have.length(0);
      const stale = new Date(Date.now() + 60_000);
      expect((await ClientRequestRepo.findBriefless(stale, now())).map((r) => r.id)).to.include(requestId);
      expect((await ClientRequestRepo.findBriefless(new Date(Date.now() - 60_000), now())).map((r) => r.id)).to.not.include(requestId);
    });

    it("does not show a request sent to everyone (from before) in anyone's inbox", async () => {
      await prisma.clientRequest.delete({ where: { id: requestId } });
      requestId = await directRequest(null, { routingExpiresAt: new Date(Date.now() + 47 * HOUR_MS) });
      expect(await ClientRequestRepo.listRoutedFor(lawyerId, "UK", now())).to.have.length(0);
      expect(await ClientRequestRepo.listRoutedFor(otherLawyerId, "UK", now())).to.have.length(0);
    });

    it("expires when its 24h end with nobody on it, instead of going to every lawyer", async () => {
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      const due = await ClientRequestRepo.findExpired(now());
      expect(due.map((r) => r.id)).to.include(requestId);
      expect(await ClientRequestRepo.expire(requestId, now())).to.deep.equal([]);
      const after = await row();
      expect(after.status).to.equal("EXPIRED");
      expect(after.requestedOnly).to.equal(true);
    });

    it("expires when its lawyer lets the hold lapse, instead of going to every lawyer", async () => {
      await claim().expect(200);
      const held = (await row()).claims[0]!;
      await prisma.clientRequestClaim.update({ where: { id: held.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      expect(await ClientRequestClaimRepo.lapse({ id: held.id, requestId, lawyerId }, now())).to.equal(true);
      const lapsed = await row();
      expect(lapsed.status).to.equal("ROUTED");
      expect(lapsed.requestedOnly).to.equal(true);
      expect(lapsed.announcedAt).to.equal(null);
      expect(lapsed.excludedLawyerIds).to.include(lawyerId);
      expect((await ClientRequestRepo.findExpired(now())).map((r) => r.id)).to.include(requestId);
    });

    it("expires when its lawyer gives it back", async () => {
      await claim().expect(200);
      await request(app).post(`/api/client-requests/${requestId}/release`).set(asLawyer(lawyerId, orgId)).send({ reason: "CONFLICT" }).expect(200);
      const released = await row();
      expect(released.requestedOnly).to.equal(true);
      expect((await ClientRequestRepo.findExpired(now())).map((r) => r.id)).to.include(requestId);
    });

    it("ends straight away when its lawyer passes on it", async () => {
      expect(await ClientRequestNotifySvc.endDirect(requestId, now())).to.equal(true);
      expect((await ClientRequestRepo.findExpired(now())).map((r) => r.id)).to.include(requestId);
      // Not once a lawyer is on it.
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() + HOUR_MS) } });
      await claim().expect(200);
      expect(await ClientRequestNotifySvc.endDirect(requestId, now())).to.equal(false);
    });
  });

  describe("what the lawyer sees once engaged", () => {
    it("is the request as engaged, to the lawyer only", async () => {
      await claim().expect(200);
      await approve().expect(200);
      const { body } = await lawyerView().expect(200);
      expect(body.status).to.equal("ENGAGED");
      expect(body.engagement).to.deep.include({ closedAt: null });
      await lawyerView(otherLawyerId, otherOrgId).expect(404);
    });
  });
});
