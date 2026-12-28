/** Feature 11.3: POST /api/my-cases/:caseId/drafts posts a "Draft a document" request as a chat
 * turn, and a generated draft keeps its text. Runs against the real database; the chat queue is
 * stubbed, so no AI is called. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { describe, it, before, after, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ChatRepo from "../src/repositories/chat.repository";
import AccountLimitsSvc from "../src/services/account-limits.service";
import ChatSvc from "../src/services/chat.service";
import { chatGenerationQueueFor, type ChatGenerationJob } from "../src/queues/chat-generation.queue";

describe("Draft a document: POST /api/my-cases/:caseId/drafts", function () {
  this.timeout(30000);
  const owner = randomUUID();
  const outsider = randomUUID();
  const noConsent = randomUUID();
  const ukLawyer = randomUUID();
  const orgId = randomUUID();
  const ukOrgId = randomUUID();
  const caseId = randomUUID();
  const ukCaseId = randomUUID();
  const auth = (userId: string) => ({ Authorization: `Bearer ${loginToken(userId, false).accessToken}`, "X-Organization-Id": userId === ukLawyer ? ukOrgId : orgId });
  const enqueued: ChatGenerationJob[] = [];
  let originalEnqueue: unknown;
  const originalBudget = AccountLimitsSvc.assertAccountHasBudget;
  let originalSession: unknown;

  before(async () => {
    const ph = await prisma.tenant.upsert({ where: { code: "PH" }, update: {}, create: { code: "PH", name: "Philippines" } });
    const uk = await prisma.tenant.upsert({ where: { code: "UK" }, update: {}, create: { code: "UK", name: "United Kingdom" } });
    for (const [id, tenantId] of [[owner, ph.id], [outsider, ph.id], [noConsent, ph.id], [ukLawyer, uk.id]] as const) {
      await prisma.user.create({ data: { id, username: id, email: `${id}@example.com`, role: "LAWYER", tenantId } });
    }
    // A lawyer may run AI by default; noConsent switched it off.
    await prisma.consent.create({ data: { userId: noConsent, purpose: "AI_PROCESSING", version: "fixture", grantedAt: new Date(Date.now() - 60_000), withdrawnAt: new Date(), source: "settings" } });
    await prisma.organization.create({ data: { id: orgId, name: "Draft Firm", slug: `draft-${orgId}`, createdById: owner, tenantId: ph.id } });
    await prisma.organization.create({ data: { id: ukOrgId, name: "UK Firm", slug: `draft-uk-${ukOrgId}`, createdById: ukLawyer, tenantId: uk.id } });
    await prisma.organizationMember.create({ data: { organizationId: orgId, userId: owner, role: "OWNER" } });
    await prisma.organizationMember.create({ data: { organizationId: orgId, userId: noConsent, role: "MEMBER" } });
    await prisma.organizationMember.create({ data: { organizationId: ukOrgId, userId: ukLawyer, role: "OWNER" } });
    await prisma.case.create({ data: { id: caseId, userId: owner, organizationId: orgId, caseName: "Dela Cruz v. Santos", jurisdiction: "RTC Branch 10, Makati" } });
    await prisma.party.createMany({ data: [
      { caseId, name: "Juan Dela Cruz", designation: "Petitioner / Plaintiff" },
      { caseId, name: "Maria Santos", designation: "Respondent / Defendant" },
    ] });
    await prisma.case.create({ data: { id: ukCaseId, userId: ukLawyer, organizationId: ukOrgId, caseName: "UK case" } });
    // The AI allowance has its own tests (account-limits.spec.ts); these lawyers have no plan.
    (AccountLimitsSvc as any).assertAccountHasBudget = async () => {};
    originalSession = (ChatSvc as any).resolveChatWonderSession;
    (ChatSvc as any).resolveChatWonderSession = async () => "test-session";
    const queue = chatGenerationQueueFor("lawyer") as any;
    originalEnqueue = queue.enqueue;
    queue.enqueue = (job: ChatGenerationJob) => { enqueued.push(job); };
  });

  after(async () => {
    (chatGenerationQueueFor("lawyer") as any).enqueue = originalEnqueue;
    (AccountLimitsSvc as any).assertAccountHasBudget = originalBudget;
    (ChatSvc as any).resolveChatWonderSession = originalSession;
    await prisma.consultation.deleteMany({ where: { caseId: { in: [caseId, ukCaseId] } } });
    await prisma.case.deleteMany({ where: { id: { in: [caseId, ukCaseId] } } });
    await prisma.organization.deleteMany({ where: { id: { in: [orgId, ukOrgId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [owner, outsider, noConsent, ukLawyer] } } });
  });

  afterEach(() => { enqueued.length = 0; });

  const draft = (fields: Record<string, string>) => ({ templateKey: "ph-demand-letter", fields });
  const FULL = { amount: "50,000", reason: "Three months of unpaid rent", deadline_days: "15" };

  it("lists the PH templates with what the case prefills", async () => {
    const res = await request(app).get(`/api/my-cases/${caseId}/drafts/templates`).set(auth(owner)).expect(200);
    expect(res.body.templates.map((t: { key: string }) => t.key)).to.include.members(["ph-demand-letter", "ph-complaint"]);
    expect(res.body.caseValues).to.deep.equal({ caseTitle: "Dela Cruz v. Santos", court: "RTC Branch 10, Makati", plaintiffs: "Juan Dela Cruz", defendants: "Maria Santos" });
  });

  it("posts a chat turn in a new consultation with the forced tool and the case's parties filled in", async () => {
    const res = await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(owner)).send(draft(FULL));
    expect(res.status, JSON.stringify(res.body)).to.equal(202);
    expect(res.body).to.have.keys(["consultationId", "messageId"]);
    const consultation = await prisma.consultation.findUnique({ where: { id: res.body.consultationId } });
    expect(consultation?.caseId).to.equal(caseId);
    // The chat shows the lawyer a plain request; the model gets the instruction with the tool.
    const message = await prisma.message.findUnique({ where: { id: res.body.messageId } });
    expect(message?.content.split("\n")[0]).to.equal("Draft a Demand Letter");
    expect(message?.content).to.contain("- Sender name: Juan Dela Cruz");
    expect(message?.content).to.contain("- Recipient name: Maria Santos");
    expect(message?.content).not.to.contain("generate_legal_document");
    expect(message?.content).not.to.contain("document_type");
    expect(enqueued).to.have.length(1);
    expect(enqueued[0].userInput).to.contain('generate_legal_document tool with document_type "demand_letter"');
    expect(enqueued[0].userInput).to.contain("- Sender name: Juan Dela Cruz");
    expect(enqueued[0].draftRequest).to.deep.include({ templateKey: "ph-demand-letter", tool: "generate_legal_document", document_type: "demand_letter" });
    expect(enqueued[0].draftRequest?.fields.sender_name).to.equal("Juan Dela Cruz");
    const audit = await prisma.auditEvent.findFirst({ where: { caseId, action: "draft.request" } });
    expect(audit?.payload).to.deep.equal({ templateKey: "ph-demand-letter", consultationId: res.body.consultationId });
    await prisma.message.update({ where: { id: res.body.messageId }, data: { replyStatus: "DONE" } });
  });

  it("refuses an unknown template, a missing field, an unknown field, and a template outside the site", async () => {
    await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(owner)).send({ templateKey: "nope", fields: {} }).expect(400);
    await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(owner)).send(draft({ amount: "1" })).expect(400);
    await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(owner)).send(draft({ ...FULL, bogus: "x" })).expect(400);
    await request(app).post(`/api/my-cases/${ukCaseId}/drafts`).set(auth(ukLawyer)).send(draft(FULL)).expect(400);
    expect(enqueued).to.have.length(0);
  });

  it("someone who can't open the case can't draft in it, and AI consent is required", async () => {
    const outside = await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(outsider)).send(draft(FULL));
    expect(outside.status).to.be.oneOf([403, 404]);
    const res = await request(app).post(`/api/my-cases/${caseId}/drafts`).set(auth(noConsent)).send(draft(FULL));
    expect(res.status).to.equal(403);
    expect(enqueued).to.have.length(0);
  });

  it("a generated draft keeps its text, format and template", async () => {
    const consultation = await prisma.consultation.create({ data: { userId: owner, organizationId: orgId, caseId, title: "keep" } });
    const message = await prisma.message.create({ data: { consultationId: consultation.id, role: "assistant", content: "Here is the draft." } });
    const file = await prisma.file.create({ data: { filename: "demand.docx", s3Key: `test/${randomUUID()}.docx` } });
    await ChatRepo.saveGeneratedDocument(message.id, { fileId: file.id, documentType: "demand_letter", documentName: "Demand Letter", content: "# DEMAND LETTER\n\nPay.", format: "docx", templateKey: "ph-demand-letter" });
    const saved = await prisma.messageGeneratedDocument.findUnique({ where: { messageId: message.id } });
    expect(saved).to.deep.include({ content: "# DEMAND LETTER\n\nPay.", format: "docx", templateKey: "ph-demand-letter" });
    await prisma.messageGeneratedDocument.delete({ where: { messageId: message.id } });
    await prisma.file.delete({ where: { id: file.id } });
  });
});
