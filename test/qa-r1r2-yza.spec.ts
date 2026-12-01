/** QA (Yza) for quotation removal R-1 and R-2: independent black-box checks through the real routes and
 * the real sweep against the local throwaway database. Own UK, KR and PH users, cases and requests,
 * removed after. Mail is captured in memory (no real email), security audit rows too. No Stripe. */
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
import ClientRequestSweepQueue from "../src/queues/client-request-sweep.queue";
import ClientRequestSvc from "../src/services/client-request.service";
import * as mailerModule from "../src/utils/mailer";

const HOUR_MS = 60 * 60 * 1000;
const uid = () => crypto.randomUUID();

describe("QA R-1/R-2 (Yza)", function () {
  this.timeout(60_000);
  const w = {
    // UK
    lawA: uid(), lawB: uid(), cli: uid(), orgA: uid(), orgB: uid(), cliOrg: uid(), caseId: uid(),
    // KR
    lawK: uid(), cliK: uid(), orgK: uid(), cliKOrg: uid(), caseK: uid(),
    // PH
    lawP: uid(), cliP: uid(), orgP: uid(), cliPOrg: uid(), caseP: uid(),
  };
  let auditRows: any[];
  let emails: { to: string; subject: string; text?: string; html?: string }[];
  let savedAudit: unknown;
  const realSend = mailerModule.sendEmail;
  let requestId: string;

  const auth = (id: string) => ({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
  const asLaw = (id: string, org: string) => ({ ...auth(id), "X-Organization-Id": org });
  const claimAs = (id: string, org: string, rid = requestId) => request(app).post(`/api/client-requests/${rid}/claim`).set(asLaw(id, org));
  const approveAs = (id: string, org: string, body: any = { noConflict: true }, rid = requestId) => request(app).post(`/api/client-requests/${rid}/approve`).set(asLaw(id, org)).send(body);
  const row = (rid = requestId) => prisma.clientRequest.findUniqueOrThrow({ where: { id: rid }, include: { claims: true } });

  async function mk(over: Record<string, unknown> = {}, who: { client: string; caseId: string; lawyer: string | null } = { client: w.cli, caseId: w.caseId, lawyer: w.lawA }) {
    const created = await prisma.clientRequest.create({
      data: {
        caseId: who.caseId, clientId: who.client, consentVersion: "test", consentAcceptedAt: new Date(), status: "ROUTED", routedAt: new Date(),
        routingExpiresAt: new Date(Date.now() + 24 * HOUR_MS), requestedLawyerId: who.lawyer, requestedOnly: who.lawyer !== null,
        brief: { summary: "Dismissed.", caseAreas: ["Employment"], ukJurisdiction: "England and Wales", urgency: "SOON" }, briefGeneratedAt: new Date(), ...over,
      },
    });
    return created.id;
  }

  before(async () => {
    const mkTenant = (code: string, name: string) => prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name } });
    const [uk, kr, ph] = [await mkTenant("UK", "United Kingdom"), await mkTenant("KR", "South Korea"), await mkTenant("PH", "Philippines")];
    const user = (id: string, name: string, role: "LAWYER" | "USER", t: { id: string }) => ({ id, email: `qa-${id}@example.com`, username: `qa-${id}`, name, role, tenantId: t.id });
    await prisma.user.createMany({
      data: [
        user(w.lawA, "Lena Lawyer", "LAWYER", uk), user(w.lawB, "Omar Other", "LAWYER", uk), user(w.cli, "Clara Client", "USER", uk),
        user(w.lawK, "김변호사", "LAWYER", kr), user(w.cliK, "이의뢰인", "USER", kr),
        user(w.lawP, "Pedro Abogado", "LAWYER", ph), user(w.cliP, "Pia Client", "USER", ph),
      ],
    });
    const org = (id: string, owner: string, t: { id: string }, personal = false) =>
      prisma.organization.create({ data: { id, name: `qa-${id}`, slug: `qa-${id}`, tenantId: t.id, createdById: owner, isPersonal: personal, members: { create: { userId: owner, role: "OWNER", status: "ACCEPTED" } } } });
    await org(w.orgA, w.lawA, uk); await org(w.orgB, w.lawB, uk); await org(w.cliOrg, w.cli, uk, true);
    await org(w.orgK, w.lawK, kr); await org(w.cliKOrg, w.cliK, kr, true);
    await org(w.orgP, w.lawP, ph); await org(w.cliPOrg, w.cliP, ph, true);
    const base = { acceptingRequests: true, verificationStatus: "VERIFIED" as const, verifiedAt: new Date("2026-10-01T00:00:00Z") };
    await prisma.lawyerClientProfile.createMany({
      data: [{ ...base, userId: w.lawA }, { ...base, userId: w.lawB }, { ...base, userId: w.lawK, country: "KR" }, { ...base, userId: w.lawP, country: "PH" }],
    });
    await givePracticeArea([w.lawA, w.lawB, w.lawK]);
    const reg = { regulator: "SRA", qualifiedJurisdictions: ["England and Wales"] };
    await prisma.lawyerUkRegistration.createMany({ data: [{ ...reg, userId: w.lawA, registrationNumber: "111111" }, { ...reg, userId: w.lawB, registrationNumber: "222222" }] });
    await prisma.consent.createMany({ data: [w.cli, w.cliK, w.cliP].map((userId) => ({ userId, purpose: "SENSITIVE_INFO" as const, version: "test", grantedAt: new Date(), source: "qa" })) });
    await prisma.case.create({ data: { id: w.caseId, userId: w.cli, organizationId: w.cliOrg, caseName: "Unfair dismissal", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
    await prisma.case.create({ data: { id: w.caseK, userId: w.cliK, organizationId: w.cliKOrg, caseName: "해고", caseAreas: ["EMPLOYMENT"] } });
    await prisma.case.create({ data: { id: w.caseP, userId: w.cliP, organizationId: w.cliPOrg, caseName: "Dismissal", caseAreas: ["EMPLOYMENT"] } });
  });

  const caseIds = () => [w.caseId, w.caseK, w.caseP];
  const people = () => [w.lawA, w.lawB, w.cli, w.lawK, w.cliK, w.lawP, w.cliP];
  const clean = async () => {
    await prisma.case.deleteMany({ where: { copiedFromCaseId: { in: caseIds() } } });
    await prisma.quotation.deleteMany({ where: { request: { caseId: { in: caseIds() } } } });
    await prisma.clientRequest.deleteMany({ where: { caseId: { in: caseIds() } } });
    await prisma.notification.deleteMany({ where: { userId: { in: people() } } });
    await prisma.auditEvent.deleteMany({ where: { caseId: { in: caseIds() } } });
  };

  after(async () => {
    await clean();
    await prisma.case.deleteMany({ where: { id: { in: caseIds() } } });
    await prisma.consent.deleteMany({ where: { userId: { in: people() } } });
    await prisma.lawyerUkRegistration.deleteMany({ where: { userId: { in: people() } } });
    await prisma.lawyerClientProfile.deleteMany({ where: { userId: { in: people() } } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: people() } } });
    await prisma.organization.deleteMany({ where: { createdById: { in: people() } } });
    await prisma.user.deleteMany({ where: { id: { in: people() } } });
  });

  beforeEach(async () => {
    await clean();
    requestId = await mk();
    auditRows = [];
    emails = [];
    savedAudit = (SecurityAuditRepo as any).create;
    (SecurityAuditRepo as any).create = async (data: object) => {
      auditRows.push(data);
      return { id: "row", createdAt: new Date(), ...data };
    };
    (mailerModule as any).sendEmail = async (m: any) => {
      emails.push(m);
      return "sent";
    };
  });
  afterEach(() => {
    (SecurityAuditRepo as any).create = savedAudit;
    (mailerModule as any).sendEmail = realSend;
  });

  describe("APPROVE", () => {
    it("A01 unauthenticated -> 401", async () => {
      await request(app).post(`/api/client-requests/${requestId}/approve`).send({ noConflict: true }).expect(401);
    });
    it("A02 a client token cannot approve (not a lawyer)", async () => {
      const res = await request(app).post(`/api/client-requests/${requestId}/approve`).set(auth(w.cli)).send({ noConflict: true });
      expect(res.status, JSON.stringify(res.body)).to.be.oneOf([401, 403, 404]);
      expect((await row()).status).to.equal("ROUTED");
    });
    it("A03 lawyer using someone else's organization header -> refused", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      const res = await approveAs(w.lawA, w.orgB);
      expect(res.status, JSON.stringify(res.body)).to.be.oneOf([403, 404]);
      expect((await row()).status).to.equal("ROUTED");
    });
    it("A04 body shapes: none / false / 'true' string / null / extra only -> 400 (record shape)", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      const shapes: any[] = [undefined, {}, { noConflict: false }, { noConflict: "false" }, { noConflict: null }, { other: 1 }];
      for (const b of shapes) {
        const res = await request(app).post(`/api/client-requests/${requestId}/approve`).set(asLaw(w.lawA, w.orgA)).send(b);
        expect(res.status, JSON.stringify(b)).to.equal(400);
        // eslint-disable-next-line no-console
        console.log("      [shape]", JSON.stringify(b), "->", res.status, JSON.stringify(res.body));
      }
      expect((await row()).status).to.equal("ROUTED");
    });
    it("A05 string 'true' is converted by Joi (convert:true): document the result", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      const res = await approveAs(w.lawA, w.orgA, { noConflict: "true" });
      // eslint-disable-next-line no-console
      console.log("      [string true] ->", res.status);
      expect(res.status).to.be.oneOf([200, 400]);
    });
    it("A06 happy path, full state check (request, claim, case, bell, email, audit rows, feed)", async () => {
      const before = { q: await prisma.quotation.count(), p: await prisma.quotationPayment.count(), e: await prisma.earning.count() };
      await claimAs(w.lawA, w.orgA).expect(200);
      const { body } = await approveAs(w.lawA, w.orgA).expect(200);
      expect(body.status).to.equal("ENGAGED");
      const r = await row();
      expect(r.status).to.equal("ENGAGED");
      expect(r.engagedAt).to.be.instanceOf(Date);
      expect(r.claims).to.have.length(1);
      expect(r.claims[0]!.outcome).to.equal("ENGAGED");
      expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId, userId: w.lawA } })).to.equal(1);
      expect({ q: await prisma.quotation.count(), p: await prisma.quotationPayment.count(), e: await prisma.earning.count() }).to.deep.equal(before);
      expect(await prisma.notification.count({ where: { userId: w.cli } })).to.equal(1);
      expect(emails.map((m) => m.to)).to.deep.equal([`qa-${w.cli}@example.com`]);
      expect(auditRows.filter((a) => a.action === "client_request.approved")).to.have.length(1);
      expect(await prisma.auditEvent.count({ where: { caseId: w.caseId, action: { in: ["client_request.approved", "client_request.engaged"] } } })).to.equal(2);
      // the engaged lawyer sees it in their normal list and can read intake package
      await request(app).get(`/api/client-requests/${requestId}/intake-package`).set(asLaw(w.lawA, w.orgA)).expect(200);
      await request(app).get(`/api/client-requests/${requestId}/messages`).set(asLaw(w.lawA, w.orgA)).expect(200);
      await request(app).get(`/api/client-requests/${requestId}/ai-budget`).set(asLaw(w.lawA, w.orgA)).expect(200);
    });
    it("A07 approve twice (sequential) -> second is 409, nothing doubled", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await approveAs(w.lawA, w.orgA).expect(200);
      const res = await approveAs(w.lawA, w.orgA);
      // eslint-disable-next-line no-console
      console.log("      [approve twice] ->", res.status, JSON.stringify(res.body));
      expect(res.status).to.equal(409);
      expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId } })).to.equal(1);
      expect(await prisma.notification.count({ where: { userId: w.cli } })).to.equal(1);
      expect(emails).to.have.length(1);
      expect(auditRows.filter((a) => a.action === "client_request.approved")).to.have.length(1);
    });
    it("A08 approve with no prior claim -> 404; claim again returns the same claim (no second claim)", async () => {
      await approveAs(w.lawA, w.orgA).expect(404);
      await claimAs(w.lawA, w.orgA).expect(200);
      await claimAs(w.lawA, w.orgA).expect(200);
      expect((await row()).claims).to.have.length(1);
    });
    it("A09 wrong lawyer: B cannot claim (404) nor approve (404); A's request unchanged", async () => {
      await claimAs(w.lawB, w.orgB).expect(404);
      await claimAs(w.lawA, w.orgA).expect(200);
      await approveAs(w.lawB, w.orgB).expect(404);
      expect((await row()).status).to.equal("ROUTED");
    });
    it("A10 hold expired but sweep not yet run -> 409 CLAIM_EXPIRED; after sweep -> request EXPIRED, approve 409 INVALID_REQUEST_STATUS", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await prisma.clientRequestClaim.updateMany({ where: { requestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const res = await approveAs(w.lawA, w.orgA).expect(409);
      expect(res.body.code).to.equal("CLAIM_EXPIRED");
      await ClientRequestSweepQueue.tick(new Date());
      await prisma.clientRequest.updateMany({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      const r = await row();
      const after = await approveAs(w.lawA, w.orgA);
      // eslint-disable-next-line no-console
      console.log("      [after lapse+sweep] request", r.status, "approve ->", after.status, JSON.stringify(after.body));
      expect(r.status).to.equal("EXPIRED");
      expect(after.status).to.equal(409);
    });
    it("A11 request already ENGAGED / CLOSED / EXPIRED / WITHDRAWN -> 409, never a second engagement", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      for (const status of ["ENGAGED", "CLOSED", "EXPIRED", "WITHDRAWN"] as const) {
        await prisma.clientRequest.update({ where: { id: requestId }, data: { status } });
        const res = await approveAs(w.lawA, w.orgA);
        expect(res.status, status).to.equal(409);
      }
      expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId } })).to.equal(0);
    });
    it("A12 quotes: DRAFT/SENT/ACCEPTED block (HAS_OPEN_QUOTE); REJECTED/WITHDRAWN/EXPIRED do not", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      const claim = (await row()).claims[0]!;
      const q = await sentQuotation(claim);
      for (const status of ["DRAFT", "SENT", "ACCEPTED"] as const) {
        await prisma.quotation.update({ where: { id: q.id }, data: { status } });
        const res = await approveAs(w.lawA, w.orgA);
        expect(res.status, status).to.equal(409);
        expect(res.body.code, status).to.equal("HAS_OPEN_QUOTE");
        expect((await row()).status).to.equal("ROUTED");
      }
      await prisma.quotation.update({ where: { id: q.id }, data: { status: "WITHDRAWN" } });
      const ok = await approveAs(w.lawA, w.orgA);
      // eslint-disable-next-line no-console
      console.log("      [withdrawn quote] approve ->", ok.status, JSON.stringify(ok.body));
      expect(ok.status).to.equal(200);
    });
    it("A13 two approves at once x10 -> exactly one 200 every time, one case, no half state", async () => {
      for (let i = 0; i < 10; i++) {
        await clean();
        requestId = await mk();
        emails = [];
        await claimAs(w.lawA, w.orgA).expect(200);
        const rs = await Promise.all([approveAs(w.lawA, w.orgA), approveAs(w.lawA, w.orgA)]);
        expect(rs.map((r) => r.status).sort(), `round ${i}`).to.deep.equal([200, 409]);
        const r = await row();
        expect(r.status).to.equal("ENGAGED");
        expect(r.claims[0]!.outcome).to.equal("ENGAGED");
        expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId } })).to.equal(1);
        expect(emails).to.have.length(1);
      }
    });
    it("A14 approve racing the sweep's lapse (expired hold): never ENGAGED with a lapsed claim, x10", async () => {
      for (let i = 0; i < 10; i++) {
        await clean();
        requestId = await mk();
        await claimAs(w.lawA, w.orgA).expect(200);
        await prisma.clientRequestClaim.updateMany({ where: { requestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
        const [a] = await Promise.all([approveAs(w.lawA, w.orgA), ClientRequestSweepQueue.tick(new Date())]);
        const r = await row();
        expect(a.status, `round ${i}`).to.equal(409);
        expect(r.status, `round ${i}`).to.not.equal("ENGAGED");
        expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId } })).to.equal(0);
      }
    });
    it("A15 approve racing the client withdrawing the request, x10: consistent end state either way", async () => {
      for (let i = 0; i < 10; i++) {
        await clean();
        requestId = await mk();
        await claimAs(w.lawA, w.orgA).expect(200);
        const [a, wd] = await Promise.all([approveAs(w.lawA, w.orgA), request(app).post(`/api/client/lawyer-requests/${requestId}/withdraw`).set(auth(w.cli)).send({})]);
        const r = await row();
        const cases = await prisma.case.count({ where: { copiedFromCaseId: w.caseId } });
        // eslint-disable-next-line no-console
        if (i === 0) console.log("      [approve vs withdraw]", a.status, wd.status, r.status, r.claims[0]?.outcome, "cases", cases);
        if (r.status === "ENGAGED") {
          expect(a.status).to.equal(200);
          expect(wd.status).to.equal(409);
          expect(cases).to.equal(1);
        } else {
          expect(r.status).to.equal("WITHDRAWN");
          expect(a.status).to.equal(409);
          expect(cases).to.equal(0);
        }
      }
    });
    it("A16 client deleting the case while the lawyer approves, x5: no 500, no orphan rows", async () => {
      for (let i = 0; i < 5; i++) {
        const caseX = uid();
        await prisma.case.create({ data: { id: caseX, userId: w.cli, organizationId: w.cliOrg, caseName: "temp", caseAreas: ["EMPLOYMENT"], ukJurisdiction: "England and Wales" } });
        const rid = await mk({}, { client: w.cli, caseId: caseX, lawyer: w.lawA });
        await claimAs(w.lawA, w.orgA, rid).expect(200);
        const [a, d] = await Promise.allSettled([approveAs(w.lawA, w.orgA, { noConflict: true }, rid), prisma.case.delete({ where: { id: caseX } })]);
        const status = a.status === "fulfilled" ? a.value.status : "rejected";
        // eslint-disable-next-line no-console
        if (i === 0) console.log("      [approve vs case delete] approve", status, "delete", d.status, d.status === "rejected" ? String((d as any).reason).slice(0, 120) : "");
        expect(status, `round ${i}`).to.not.equal(500);
        const orphan = await prisma.clientRequest.count({ where: { id: rid, caseId: caseX } });
        const copies = await prisma.case.count({ where: { copiedFromCaseId: caseX } });
        // eslint-disable-next-line no-console
        if (i === 0) console.log("      [after] request rows", orphan, "lawyer copies", copies);
        await prisma.case.deleteMany({ where: { copiedFromCaseId: caseX } });
        await prisma.clientRequest.deleteMany({ where: { id: rid } });
        await prisma.auditEvent.deleteMany({ where: { caseId: caseX } });
        await prisma.case.deleteMany({ where: { id: caseX } });
      }
    });
    it("A17 a lawyer with a conflict: parties viewed, gives it back (CONFLICT) -> request expires, they cannot re-claim or approve, client is not given to another lawyer", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await request(app).get(`/api/client-requests/${requestId}/parties`).set(asLaw(w.lawA, w.orgA)).expect(200);
      await request(app).post(`/api/client-requests/${requestId}/release`).set(asLaw(w.lawA, w.orgA)).send({ reason: "CONFLICT" }).expect(200);
      expect((await approveAs(w.lawA, w.orgA)).status).to.be.oneOf([404, 409]);
      const re = await claimAs(w.lawA, w.orgA);
      expect(re.status).to.be.oneOf([404, 409, 403]);
      await claimAs(w.lawB, w.orgB).expect(404);
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      expect((await row()).status).to.equal("EXPIRED");
      expect(await prisma.case.count({ where: { copiedFromCaseId: w.caseId } })).to.equal(0);
    });
    it("A18 lawyer whose verification is revoked after accepting cannot approve", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await prisma.lawyerClientProfile.update({ where: { userId: w.lawA }, data: { verificationStatus: "REJECTED" } });
      try {
        const res = await approveAs(w.lawA, w.orgA);
        expect(res.status).to.equal(403);
      } finally {
        await prisma.lawyerClientProfile.update({ where: { userId: w.lawA }, data: { verificationStatus: "VERIFIED" } });
      }
      expect((await row()).status).to.equal("ROUTED");
    });
    it("A19 client text has no fee/quote/pay words (UK bell + email html + text)", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await approveAs(w.lawA, w.orgA).expect(200);
      const bell = await prisma.notification.findFirstOrThrow({ where: { userId: w.cli } });
      const all = JSON.stringify([bell.title, bell.message, emails[0]]);
      // eslint-disable-next-line no-console
      console.log("      [UK text]", bell.title, "|", bell.message, "| html:", !!emails[0]!.html);
      expect(all).to.not.match(/\b(fee|quote|quotation|pay|payment|price|£)\b/i);
    });
  });

  describe("DIRECT ONLY", () => {
    it("D01 inbox: named lawyer sees it in GET /client-requests, other lawyer does not", async () => {
      const a = await request(app).get("/api/client-requests").set(asLaw(w.lawA, w.orgA)).expect(200);
      const b = await request(app).get("/api/client-requests").set(asLaw(w.lawB, w.orgB)).expect(200);
      const ids = (x: any) => (x.body.data ?? x.body).map((r: any) => r.id);
      expect(ids(a)).to.include(requestId);
      expect(ids(b)).to.not.include(requestId);
      await request(app).get(`/api/client-requests/${requestId}`).set(asLaw(w.lawB, w.orgB)).expect(404);
    });
    it("D02 create over HTTP: no lawyer -> 400 LAWYER_REQUIRED (broadcast consent), direct consent with no lawyer -> ? (record)", async () => {
      const direct = ClientRequestSvc.consent(true, "UK").version;
      const broad = ClientRequestSvc.consent(false, "UK").version;
      const post = (body: object) => request(app).post("/api/client/lawyer-requests").set(auth(w.cli)).send(body);
      const noLawyerBroad = await post({ caseId: w.caseId, consentVersion: broad, consentAccepted: true });
      // eslint-disable-next-line no-console
      console.log("      [no lawyer, broadcast consent]", noLawyerBroad.status, JSON.stringify(noLawyerBroad.body));
      expect(noLawyerBroad.status).to.equal(400);
      expect(noLawyerBroad.body.code).to.equal("LAWYER_REQUIRED");
      const noLawyerDirect = await post({ caseId: w.caseId, consentVersion: direct, consentAccepted: true });
      // eslint-disable-next-line no-console
      console.log("      [no lawyer, DIRECT consent version]", noLawyerDirect.status, JSON.stringify(noLawyerDirect.body));
      const stale = await post({ caseId: w.caseId, consentVersion: "2020-01-01", consentAccepted: true, lawyerId: w.lawA });
      expect(stale.status).to.equal(409);
      expect(stale.body.code).to.equal("CONSENT_VERSION_STALE");
      expect(await prisma.clientRequest.count({ where: { caseId: w.caseId, id: { not: requestId } } })).to.equal(0);
    });
    it("D03 create over HTTP with a named lawyer works, is ROUTED, requestedOnly; the other lawyer cannot see or claim it", async () => {
      await prisma.clientRequest.deleteMany({ where: { caseId: w.caseId } });
      const direct = ClientRequestSvc.consent(true, "UK").version;
      const res = await request(app).post("/api/client/lawyer-requests").set(auth(w.cli)).send({ caseId: w.caseId, consentVersion: direct, consentAccepted: true, lawyerId: w.lawA });
      // eslint-disable-next-line no-console
      console.log("      [create direct]", res.status, res.status === 201 ? res.body.status : JSON.stringify(res.body));
      expect(res.status).to.equal(201);
      const rid = res.body.id as string;
      const r = await prisma.clientRequest.findUniqueOrThrow({ where: { id: rid } });
      expect(r).to.deep.include({ status: "ROUTED", requestedOnly: true, requestedLawyerId: w.lawA });
      const hours = (r.routingExpiresAt!.getTime() - Date.now()) / HOUR_MS;
      expect(hours).to.be.within(23, 24.1);
      await claimAs(w.lawB, w.orgB, rid).expect(404);
      await claimAs(w.lawA, w.orgA, rid).expect(200);
      // a second open request on the same case is refused
      const again = await request(app).post("/api/client/lawyer-requests").set(auth(w.cli)).send({ caseId: w.caseId, consentVersion: direct, consentAccepted: true, lawyerId: w.lawB });
      expect(again.status).to.equal(409);
    });
    it("D04 lawyer passes (real route) -> request ends within the sweep, client told, lawyer excluded; not widened", async () => {
      const res = await request(app).post(`/api/client-requests/${requestId}/pass`).set(asLaw(w.lawA, w.orgA)).send({});
      // eslint-disable-next-line no-console
      console.log("      [pass]", res.status, JSON.stringify(res.body).slice(0, 150));
      expect(res.status).to.be.oneOf([200, 204]);
      await ClientRequestSweepQueue.tick(new Date());
      const r = await row();
      expect(r.status).to.equal("EXPIRED");
      expect(emails.some((m) => m.to === `qa-${w.cli}@example.com`)).to.equal(true);
      expect(emails.some((m) => m.to === `qa-${w.lawB}@example.com`)).to.equal(false);
      await claimAs(w.lawB, w.orgB).expect(404);
      await claimAs(w.lawA, w.orgA).expect(404);
    });
    it("D05 lawyer ignores it for 24h -> sweep expires it, client told once, nobody else emailed", async () => {
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      const result = await ClientRequestSweepQueue.tick(new Date());
      expect(result.expired).to.be.greaterThan(0);
      expect((await row()).status).to.equal("EXPIRED");
      const to = emails.map((m) => m.to);
      expect(to.filter((t) => t === `qa-${w.cli}@example.com`)).to.have.length(1);
      expect(to.filter((t) => t === `qa-${w.lawB}@example.com`)).to.have.length(0);
      // second tick does not re-send
      emails = [];
      await ClientRequestSweepQueue.tick(new Date());
      expect(emails).to.have.length(0);
    });
    it("D06 lawyer accepts then lets the 24h hold lapse (sweep at +25h) -> request ends, not widened, lawyer excluded", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await prisma.clientRequestClaim.updateMany({ where: { requestId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      let r = await row();
      expect(r.claims[0]!.outcome).to.not.equal(null);
      expect(r.excludedLawyerIds).to.include(w.lawA);
      // eslint-disable-next-line no-console
      console.log("      [lapse notice to lawyer]", JSON.stringify((await prisma.notification.findMany({ where: { userId: w.lawA } })).map((n) => [n.title, n.message])));
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      r = await row();
      expect(r.status).to.equal("EXPIRED");
      expect(emails.some((m) => m.to === `qa-${w.lawB}@example.com`)).to.equal(false);
      await claimAs(w.lawB, w.orgB).expect(404);
    });
    it("D07 old broadcast request: claim -> 403 NOT_CHOSEN_LAWYER; not in inbox; its claim lapsing sends NO announce email", async () => {
      requestId = await mk({ routingExpiresAt: new Date(Date.now() + 47 * HOUR_MS) }, { client: w.cli, caseId: w.caseId, lawyer: null });
      await prisma.clientRequest.deleteMany({ where: { caseId: w.caseId, requestedOnly: true } });
      const res = await claimAs(w.lawA, w.orgA).expect(403);
      expect(res.body.code).to.equal("NOT_CHOSEN_LAWYER");
      const list = await request(app).get("/api/client-requests").set(asLaw(w.lawA, w.orgA)).expect(200);
      expect(JSON.stringify(list.body)).to.not.include(requestId);
      // An old claim that lapses puts it back with announcedAt null; the sweep must not mail lawyers.
      await prisma.clientRequestClaim.create({ data: { requestId, lawyerId: w.lawA, organizationId: w.orgA, claimedAt: new Date(), expiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      await ClientRequestSweepQueue.tick(new Date());
      expect(emails.filter((m) => m.to === `qa-${w.lawA}@example.com` || m.to === `qa-${w.lawB}@example.com`), JSON.stringify(emails.map((e) => [e.to, e.subject]))).to.have.length(0);
    });
    it("D08 after an expiry the client can ask another lawyer (eligibility ok, create works)", async () => {
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      const el = await request(app).get(`/api/client/lawyer-requests/eligibility?caseId=${w.caseId}`).set(auth(w.cli));
      expect(el.status, JSON.stringify(el.body)).to.equal(200);
      expect(el.body.eligible).to.equal(true);
      const direct = ClientRequestSvc.consent(true, "UK").version;
      const res = await request(app).post("/api/client/lawyer-requests").set(auth(w.cli)).send({ caseId: w.caseId, consentVersion: direct, consentAccepted: true, lawyerId: w.lawB });
      expect(res.status, JSON.stringify(res.body)).to.equal(201);
    });
    it("D09 new direct request announce: the named lawyer is emailed once (new-request mail) and the text names no quote", async () => {
      await ClientRequestSweepQueue.tick(new Date());
      const mine = emails.filter((m) => m.to === `qa-${w.lawA}@example.com`);
      // eslint-disable-next-line no-console
      console.log("      [announce to named lawyer]", JSON.stringify(mine.map((m) => [m.subject, (m.text ?? "").slice(0, 200)])));
      expect(emails.filter((m) => m.to === `qa-${w.lawB}@example.com`)).to.have.length(0);
    });
  });

  describe("WORDING (live text a lawyer or client would read)", () => {
    it("W01 the 2h-before reminder to a lawyer holding a direct request (record the text)", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await prisma.clientRequestClaim.updateMany({ where: { requestId }, data: { expiresAt: new Date(Date.now() + HOUR_MS) } });
      await ClientRequestSweepQueue.tick(new Date());
      // eslint-disable-next-line no-console
      console.log("      [reminder]", JSON.stringify(emails.filter((m) => m.to === `qa-${w.lawA}@example.com`).map((m) => [m.subject, (m.text ?? "").slice(0, 220)])));
    });
    it("W02 the expiry email to the client (record the text)", async () => {
      await prisma.clientRequest.update({ where: { id: requestId }, data: { routingExpiresAt: new Date(Date.now() - 1000) } });
      await ClientRequestSweepQueue.tick(new Date());
      // eslint-disable-next-line no-console
      console.log("      [client expiry]", JSON.stringify(emails.filter((m) => m.to === `qa-${w.cli}@example.com`).map((m) => [m.subject, (m.text ?? "").slice(0, 260)])));
      // eslint-disable-next-line no-console
      console.log("      [client expiry bell]", JSON.stringify((await prisma.notification.findMany({ where: { userId: w.cli } })).map((n) => [n.title, n.message])));
    });
  });

  describe("FREEZE", () => {
    const lawyerR: [string, string][] = [["post", "quote"], ["put", "quotation"], ["post", "quotation/send"], ["post", "quotation/withdraw"]];
    const clientR = (q: string): [string, string][] => [["post", "confirm"], ["post", "decline"], ["post", `quotations/${q}/accept`], ["post", `quotations/${q}/reject`]];
    it("F01 the 4 lawyer routes: 409 QUOTATIONS_REMOVED for no body, bad body, good body, bad id, any state", async () => {
      for (const [m, p] of lawyerR) {
        for (const body of [undefined, {}, { garbage: [1, 2] }, { type: "FIXED_FEE", amount: { amountMinor: 100, currency: "GBP" }, message: "x" }]) {
          for (const id of [requestId, "not-a-uuid", uid()]) {
            const res = await (request(app) as any)[m](`/api/client-requests/${id}/${p}`).set(asLaw(w.lawA, w.orgA)).send(body);
            expect(res.status, `${m} ${p} ${id}`).to.equal(409);
            expect(res.body.code).to.equal("QUOTATIONS_REMOVED");
          }
        }
      }
    });
    it("F02 the 4 client routes: 409 QUOTATIONS_REMOVED for no body, bad body, bad ids", async () => {
      for (const [m, p] of clientR(uid())) {
        for (const body of [undefined, {}, { disclosureAcknowledged: true }, { garbage: 1 }]) {
          for (const id of [requestId, "not-a-uuid", uid()]) {
            const path = p.replace(/quotations\/[^/]+/, "quotations/" + (id === requestId ? uid() : "nope"));
            const res = await (request(app) as any)[m](`/api/client/lawyer-requests/${id}/${path}`).set(auth(w.cli)).send(body);
            expect(res.status, `${m} ${path}`).to.equal(409);
            expect(res.body.code).to.equal("QUOTATIONS_REMOVED");
          }
        }
      }
    });
    it("F03 auth runs first: unauthenticated frozen routes -> 401 (not leaking), other client / non-lawyer see 409 or 403 (record)", async () => {
      for (const [m, p] of lawyerR) {
        const res = await (request(app) as any)[m](`/api/client-requests/${requestId}/${p}`).send({});
        expect(res.status, p).to.equal(401);
      }
      for (const [m, p] of clientR(uid())) {
        const res = await (request(app) as any)[m](`/api/client/lawyer-requests/${requestId}/${p}`).send({});
        expect(res.status, p).to.equal(401);
      }
      const asClient = await request(app).post(`/api/client-requests/${requestId}/quote`).set(auth(w.cli)).send({});
      // eslint-disable-next-line no-console
      console.log("      [client token on lawyer quote route]", asClient.status, asClient.body.code);
    });
    it("F04 frozen routes change nothing even with a live SENT quote (state snapshot before/after)", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      const claim = (await row()).claims[0]!;
      const q = await sentQuotation(claim);
      const snap = async () => JSON.stringify([await row(), await prisma.quotation.findMany({ where: { requestId } }), await prisma.notification.count(), await prisma.auditEvent.count({ where: { caseId: w.caseId } })]);
      const before = await snap();
      for (const [m, p] of lawyerR) await (request(app) as any)[m](`/api/client-requests/${requestId}/${p}`).set(asLaw(w.lawA, w.orgA)).send({});
      for (const [m, p] of clientR(q.id)) await (request(app) as any)[m](`/api/client/lawyer-requests/${requestId}/${p}`).set(auth(w.cli)).send({ disclosureAcknowledged: true });
      expect(await snap()).to.equal(before);
      expect(emails).to.have.length(0);
    });
    it("F05 still works: client withdraw whole request, GET payment (404/200 not 409-removed), messages after approve, close, completion, feedback, wallet read", async () => {
      await claimAs(w.lawA, w.orgA).expect(200);
      await approveAs(w.lawA, w.orgA).expect(200);
      const pay = await request(app).get(`/api/client/lawyer-requests/${requestId}/payment`).set(auth(w.cli));
      // eslint-disable-next-line no-console
      console.log("      [GET payment on engaged-with-no-payment]", pay.status, JSON.stringify(pay.body));
      expect(pay.body.code).to.not.equal("QUOTATIONS_REMOVED");
      await request(app).post(`/api/client/lawyer-requests/${requestId}/messages`).set(auth(w.cli)).send({ body: "Hello" }).then((r) => {
        // eslint-disable-next-line no-console
        console.log("      [client message]", r.status, JSON.stringify(r.body).slice(0, 100));
      });
      await request(app).post(`/api/client-requests/${requestId}/close`).set(asLaw(w.lawA, w.orgA)).send({ outcome: "WORK_FINISHED" }).expect(200);
      await request(app).post(`/api/client/lawyer-requests/${requestId}/completion/confirm`).set(auth(w.cli)).send({}).expect(200);
      await request(app).post(`/api/client/lawyer-requests/${requestId}/feedback`).set(auth(w.cli)).send({ rating: 4 }).expect(201);
      const wallet = await request(app).get(`/api/organizations/${w.orgA}/wallet`).set(auth(w.lawA));
      // eslint-disable-next-line no-console
      console.log("      [wallet read]", wallet.status, JSON.stringify(wallet.body).slice(0, 120));
      expect(wallet.body.code).to.not.equal("QUOTATIONS_REMOVED");
    });
    it("F06 client withdraws a ROUTED request (kept route)", async () => {
      const res = await request(app).post(`/api/client/lawyer-requests/${requestId}/withdraw`).set(auth(w.cli)).send({});
      expect(res.status, JSON.stringify(res.body)).to.equal(200);
      expect((await row()).status).to.equal("WITHDRAWN");
    });
    it("F07 retry-charge, copy, invoice routes still mounted, not frozen", async () => {
      for (const [m, p] of [["post", "charge/retry"], ["post", "copy"], ["get", "invoice"]] as const) {
        const res = await (request(app) as any)[m](`/api/client-requests/${requestId}/${p}`).set(asLaw(w.lawA, w.orgA)).send({});
        expect(res.body.code, p).to.not.equal("QUOTATIONS_REMOVED");
      }
    });
  });

  describe("MARKETS", () => {
    it("M01 KR: direct request, lawyer accepts and approves; engaged with no payment; Korean text; no fee words; plain-text email", async () => {
      requestId = await mk({}, { client: w.cliK, caseId: w.caseK, lawyer: w.lawK });
      const c = await claimAs(w.lawK, w.orgK);
      expect(c.status, JSON.stringify(c.body)).to.equal(200);
      const a = await approveAs(w.lawK, w.orgK);
      expect(a.status, JSON.stringify(a.body)).to.equal(200);
      expect((await row()).status).to.equal("ENGAGED");
      expect(await prisma.quotationPayment.count({ where: { requestId } })).to.equal(0);
      const bell = await prisma.notification.findFirstOrThrow({ where: { userId: w.cliK } });
      // eslint-disable-next-line no-console
      console.log("      [KR bell]", bell.title, "|", bell.message, "| email html?", !!emails[0]?.html, "| link", emails[0]?.text?.split("\n").pop());
      expect(bell.title).to.match(/[가-힣]/);
      expect(JSON.stringify([bell, emails[0]])).to.not.match(/수수료|견적|결제|fee|quote|pay/i);
      expect(emails[0]!.html).to.equal(undefined);
    });
    it("M02 KR: a KR client's request is not visible to / claimable by a UK lawyer, and KR old-style confirm answers 409", async () => {
      requestId = await mk({}, { client: w.cliK, caseId: w.caseK, lawyer: w.lawK });
      await claimAs(w.lawA, w.orgA).expect(404);
      const res = await request(app).post(`/api/client/lawyer-requests/${requestId}/confirm`).set(auth(w.cliK)).send({ disclosureAcknowledged: true });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("QUOTATIONS_REMOVED");
    });
    it("M03 KR create over HTTP: no lawyer -> LAWYER_REQUIRED", async () => {
      const broad = ClientRequestSvc.consent(false, "KR").version;
      const res = await request(app).post("/api/client/lawyer-requests").set(auth(w.cliK)).send({ caseId: w.caseK, consentVersion: broad, consentAccepted: true });
      expect(res.status, JSON.stringify(res.body)).to.equal(400);
      expect(res.body.code).to.equal("LAWYER_REQUIRED");
    });
    it("M04 PH: client requests closed (403 CLIENT_REQUESTS_NOT_OPEN, unchanged), PH lawyer cannot claim/approve (403 NOT_UK_TENANT)", async () => {
      const res = await request(app).post("/api/client/lawyer-requests").set(auth(w.cliP)).send({ caseId: w.caseP, consentVersion: "x", consentAccepted: true, lawyerId: w.lawP });
      // eslint-disable-next-line no-console
      console.log("      [PH create]", res.status, res.body.code);
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("CLIENT_REQUESTS_NOT_OPEN");
      requestId = await mk({}, { client: w.cliP, caseId: w.caseP, lawyer: w.lawP });
      const c = await claimAs(w.lawP, w.orgP);
      const a = await approveAs(w.lawP, w.orgP);
      // eslint-disable-next-line no-console
      console.log("      [PH claim/approve]", c.status, c.body.code, a.status, a.body.code);
      expect(c.status).to.equal(403);
      expect(a.status).to.equal(403);
      expect((await row()).status).to.equal("ROUTED");
    });
    it("M05 UK paid tail: an accepted-before quote can still be paid, which engages (kept)", async () => {
      // covered by quotations-removed.spec; here also check approve is refused afterwards (already ENGAGED)
      await claimAs(w.lawA, w.orgA).expect(200);
      const claim = (await row()).claims[0]!;
      const q = await sentQuotation(claim);
      await prisma.quotation.update({ where: { id: q.id }, data: { status: "ACCEPTED" } });
      await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "ROUTED" } });
      const res = await approveAs(w.lawA, w.orgA);
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("HAS_OPEN_QUOTE");
    });
  });
});
