/** Feature 13: the firm's PH ID masking switch, the counts of what was hidden, and chat-wonder's
 * /case-document reads hiding PH numbers while the stored text keeps them. Runs against the real
 * database, creating its own rows and removing them. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { describe, it, before, after, beforeEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import SecurityAuditSvc from "../src/services/security-audit.service";
import OrganizationAiSettingsSvc from "../src/services/organization-ai-settings.service";
import AiRedactionSvc from "../src/services/ai-redaction.service";
import DocumentChunkSvc from "../src/services/document-chunk.service";

describe("PH ID masking: firm switch, hidden counts and case-document reads", function () {
  this.timeout(30000);
  const owner = randomUUID();
  const member = randomUUID();
  const outsider = randomUUID();
  const orgId = randomUUID();
  const caseId = randomUUID();
  const docId = randomUUID();
  const chunkId = randomUUID();
  const auth = (userId: string) => ({ Authorization: `Bearer ${loginToken(userId, false).accessToken}` });
  const STORED = "Client TIN: 123-456-789-000 and SSS No. 34-0123456-7";

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, update: {}, create: { code: "PH", name: "Philippines" } });
    for (const id of [owner, member, outsider]) {
      await prisma.user.create({ data: { id, username: id, email: `${id}@example.com`, role: "LAWYER", tenantId: tenant.id } });
    }
    await prisma.organization.create({ data: { id: orgId, name: "Mask Firm", slug: `mask-${orgId}`, createdById: owner, tenantId: tenant.id } });
    await prisma.organizationMember.create({ data: { organizationId: orgId, userId: owner, role: "OWNER" } });
    await prisma.organizationMember.create({ data: { organizationId: orgId, userId: member, role: "MEMBER" } });
    await prisma.case.create({ data: { id: caseId, userId: owner, organizationId: orgId, caseName: "Mask case" } });
    await prisma.document.create({ data: { id: docId, userId: owner, organizationId: orgId, caseId, name: "affidavit.pdf", ragStatus: "READY" } });
    await prisma.caseDocumentChunk.create({ data: { id: chunkId, caseDocumentId: docId, chunkIndex: 0, chunkText: STORED, charCount: STORED.length } });
  });

  after(async () => {
    await prisma.aiRedactionCount.deleteMany({ where: { userId: { in: [owner, member, outsider] } } });
    await prisma.caseDocumentChunk.deleteMany({ where: { id: chunkId } });
    await prisma.document.deleteMany({ where: { id: docId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.organization.deleteMany({ where: { id: orgId } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, member, outsider] } } });
  });

  beforeEach(() => OrganizationAiSettingsSvc.clearCache());

  describe("firm AI settings", () => {
    it("are on by default for any member to read", async () => {
      const res = await request(app).get(`/api/organizations/${orgId}/ai-settings`).set(auth(member)).expect(200);
      expect(res.body.maskPhIds).to.equal(true);
    });

    it("a member can't change them; an owner can, and the change is audited once", async () => {
      await request(app).put(`/api/organizations/${orgId}/ai-settings`).set(auth(member)).send({ maskPhIds: false }).expect(403);
      await request(app).put(`/api/organizations/${orgId}/ai-settings`).set(auth(owner)).send({ maskPhIds: "no" }).expect(400);

      const recorded: { action: string; payload?: unknown }[] = [];
      const original = SecurityAuditSvc.record;
      (SecurityAuditSvc as any).record = async (entry: { action: string; payload?: unknown }) => { recorded.push(entry); };
      try {
        const res = await request(app).put(`/api/organizations/${orgId}/ai-settings`).set(auth(owner)).send({ maskPhIds: false }).expect(200);
        expect(res.body.maskPhIds).to.equal(false);
        await request(app).put(`/api/organizations/${orgId}/ai-settings`).set(auth(owner)).send({ maskPhIds: false }).expect(200);
      } finally {
        (SecurityAuditSvc as any).record = original;
      }
      expect(recorded.map((r) => r.action)).to.deep.equal(["org.ai_settings_updated"]);
      expect(recorded[0].payload).to.deep.equal({ maskPhIds: false });
      expect(await OrganizationAiSettingsSvc.phIdMasking(orgId)).to.equal(false);
      await OrganizationAiSettingsSvc.update(orgId, owner, { maskPhIds: true });
    });

    it("an outsider can't read them", async () => {
      const res = await request(app).get(`/api/organizations/${orgId}/ai-settings`).set(auth(outsider));
      expect(res.status).to.be.oneOf([403, 404]);
    });

    it("a lawyer's own workspace always hides PH numbers", async () => {
      expect(await OrganizationAiSettingsSvc.phIdMasking(null)).to.equal(true);
    });
  });

  describe("chat-wonder's case-document read", () => {
    it("hides PH numbers in what it returns while the stored chunk keeps them", async () => {
      const doc = await DocumentChunkSvc.listByDocument(`${docId}`);
      expect(doc.chunks[0].chunkText).to.equal("Client TIN: [TIN hidden] and SSS No. [SSS number hidden]");
      const stored = await prisma.caseDocumentChunk.findUnique({ where: { id: chunkId } });
      expect(stored?.chunkText).to.equal(STORED);
    });
  });

  describe("hidden counts", () => {
    it("stores counts per turn, never values, and adds them up per case", async () => {
      const messageA = randomUUID();
      const messageB = randomUUID();
      await AiRedactionSvc.recordTurn({ tally: new Map([["TIN", 2], ["SSS", 1]]), userId: owner, caseId, messageId: messageA });
      await AiRedactionSvc.recordTurn({ tally: new Map([["TIN", 1]]), userId: owner, caseId, messageId: messageB });
      await AiRedactionSvc.recordTurn({ tally: new Map(), userId: owner, caseId, messageId: randomUUID() });

      const rows = await prisma.aiRedactionCount.findMany({ where: { caseId } });
      expect(rows).to.have.length(2);
      for (const row of rows) expect(JSON.stringify(row.counts)).to.match(/^\{("[A-Z_]+":\d+,?)+\}$/);

      const res = await request(app).get(`/api/my-cases/${caseId}/ai-redactions`).set(auth(owner)).set("X-Organization-Id", orgId).expect(200);
      expect(res.body.total).to.deep.equal({ TIN: 3, SSS: 1 });
      expect(res.body.messages.find((m: { messageId: string }) => m.messageId === messageA).counts).to.deep.equal({ TIN: 2, SSS: 1 });
    });

    it("someone who can't open the case can't read them", async () => {
      const res = await request(app).get(`/api/my-cases/${caseId}/ai-redactions`).set(auth(outsider));
      expect(res.status).to.be.oneOf([403, 404]);
    });
  });
});
