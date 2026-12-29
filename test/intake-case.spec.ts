import { expect } from "chai";
import request from "supertest";
import crypto from "crypto";
import { describe, it, after } from "mocha";
import app from "../src/app";
import { Prisma } from "@prisma/client";
import prisma from "../src/lib/prisma";
import { CHAT_WONDER_API_KEY } from "../src/config";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";

async function seedClient(createdUserIds: string[], role: "USER" | "LAWYER" = "USER") {
  const userId = crypto.randomUUID();
  await prisma.user.create({
    data: { id: userId, role, email: `intake-${userId}@example.com`, username: `intake-${userId}`, name: "Sam Client" },
  });
  createdUserIds.push(userId);
  return userId;
}

// Seeds the case directly (rather than through ClientCaseSvc.create) to skip that path's regional
// pricing lookup, which this test's workspace isn't set up for.
async function seedCase(userId: string, ukJurisdiction: string | null = "England and Wales") {
  const workspace = await ClientCaseSvc.workspaceFor(userId, "Sam Client");
  const row = await prisma.case.create({
    data: {
      id: crypto.randomUUID(),
      userId,
      organizationId: workspace.id,
      caseName: "Placeholder case",
      caseAreas: ["EMPLOYMENT"],
      ukJurisdiction,
      status: "ACTIVE",
    },
  });
  return row.id;
}

describe("PATCH /api/v1/intake-cases/:caseId", () => {
  const createdUserIds: string[] = [];

  after(async () => {
    await prisma.case.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.organizationMember.deleteMany({ where: { userId: { in: createdUserIds } } });
    await prisma.organization.deleteMany({ where: { createdById: { in: createdUserIds } } });
    await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
  });

  it("refuses unconstrained model proposals and preserves manual case details", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);
    await prisma.party.create({ data: { caseId, name: "Manual Ltd", designation: "Opposing party" } });
    const patch = (body: object) => request(app).patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY).send({ userId, ...body });
    const proposed = { title: "Unverified", ukJurisdiction: "Scotland", outsideUk: true, where: "Glasgow", areas: ["OTHER"],
      side: "CLAIMANT", notes: "Private assistant-only claim", others: [{ name: "Wrong party", role: "Opposing party" }] };
    const res = await patch(proposed);
    expect(res.status).to.equal(409);
    expect(res.body.code).to.equal("INTAKE_SOURCE_REQUIRED");
    const sourceId = crypto.randomUUID();
    await prisma.intakeMessage.create({ data: { id: sourceId, role: "user", caseId, userId, content: "I paid the bill." } });
    expect((await patch({ ...proposed, sourceMessageId: sourceId })).body.code).to.equal("INTAKE_SOURCE_REQUIRED");
    const workspace = await ClientCaseSvc.workspaceFor(userId, "");
    const thread = await prisma.clientConversation.create({ data: { id: crypto.randomUUID(), userId, organizationId: workspace.id, caseId } });
    await prisma.clientConversationTurn.create({ data: { id: sourceId, replyId: crypto.randomUUID(), conversationId: thread.id,
      text: "I paid the bill.", reply: "Thank you.", filing: "filed", filedCaseId: caseId,
      filingScope: { version: 1, ranges: [[0,"I paid the bill.".length]], documentIds: [], full: true, paused: false } } });
    const acknowledged = await patch({ ...proposed, sourceMessageId: sourceId });
    expect(acknowledged.status).to.equal(200);
    expect(acknowledged.body).to.include({ outcome: "already_reviewed", title: "Placeholder case", ukJurisdiction: "England and Wales" });
    expect(acknowledged.body.others.map((p: { name: string }) => p.name)).to.deep.equal(["Manual Ltd"]);
    expect(await prisma.party.count({ where: { caseId } })).to.equal(1);
    await prisma.clientConversation.delete({ where: { id: thread.id } });
  });

  it("allows only the worker that read the previous snapshot to replace it", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);
    const workspace = await ClientCaseSvc.workspaceFor(userId, "Sam Client");
    const data = await ClientIntakeSvc.get(workspace, caseId);
    const initial = { data: { ...data, summary: "Opening" }, fingerprint: "first revision" };
    expect(await ClientIntakeRepo.saveResult(caseId, initial, null)).to.equal(true);
    const first = await ClientIntakeRepo.find(caseId);
    const updated = { data: { ...data, summary: "Client correction" }, fingerprint: "next revision" };
    expect(await ClientIntakeRepo.saveResult(caseId, updated, first)).to.equal(true);
    expect(await ClientIntakeRepo.saveResult(caseId, initial, first)).to.equal(false);
    expect(await ClientIntakeRepo.saveResult(caseId, initial, null)).to.equal(false);
    expect((await ClientIntakeRepo.find(caseId))!.data).to.include({ summary: "Client correction" });
    const history = await prisma.caseClientIntakeRevision.findMany({ where: { caseId } });
    expect(history.map(v => [v.fingerprint, (v.data as { summary: string }).summary])).to.deep.equal([["first revision", "Opening"]]);
  });

  it("keeps a legacy file out of current reads and exports until the rebuilt version commits", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);
    const workspace = await ClientCaseSvc.workspaceFor(userId, "Client");
    const empty = await ClientIntakeSvc.get(workspace, caseId);
    const { sourceValidationVersion, ...old } = empty;
    // A case file is plain JSON, but CaseIntake is an interface with no index signature, so it
    // reaches Prisma's JSON column through unknown, as the repository's own writes do.
    await prisma.caseClientIntake.create({ data: { caseId, fingerprint: "historical", generatedAt: new Date(1),
      data: { ...old, summary: "The court charged £912.", facts: [{ id: "old", text: "The court charged £912.", sources: [] }] } as unknown as Prisma.InputJsonValue } });
    const current = await ClientIntakeSvc.get(workspace, caseId);
    expect(current.status).to.equal("STALE");
    expect(current.facts).to.be.empty;
    expect(current.summary).to.be.null;
    const timeline = (await import("../src/services/client-timeline.service")).default;
    await prisma.caseClientIntake.update({ where: { caseId }, data: { data: {
      ...old, timeline: [{ id: "superseded", text: "The court charged £912." }],
    } as unknown as Prisma.InputJsonValue } });
    const promotion = await timeline.add(workspace, caseId, crypto.randomUUID(), {
      title: "Review", date: null, datePrecision: "UNKNOWN", approximate: false, disputed: false, people: [], links: [], explanation: "",
    }, "superseded").catch(err => err.code);
    expect(promotion).to.equal("TIMELINE_CONFLICT");
    const exportService = (await import("../src/services/client-case-summary.service")).default;
    const code = await exportService.exportPdf(workspace, userId, caseId, "en").catch(err => err.code);
    expect(code).to.equal("INTAKE_STALE");
    await prisma.aiGenerationJob.create({ data: { subjectId: caseId, kind: "clientIntake", status: "FAILED" } });
    try {
      expect((await ClientIntakeSvc.get(workspace, caseId)).status).to.equal("FAILED");
      expect(await exportService.exportPdf(workspace, userId, caseId, "en").catch(err => err.code)).to.equal("INTAKE_FAILED");
    } finally {
      await prisma.aiGenerationJob.deleteMany({ where: { subjectId: caseId, kind: "clientIntake" } });
    }
    await prisma.caseClientIntake.update({ where: { caseId }, data: { generatedAt: null } });
    const historical = await ClientIntakeRepo.find(caseId);
    expect(await ClientIntakeRepo.saveResult(caseId, { data: empty, fingerprint: "revalidated" }, historical)).to.equal(true);
    const archived = await prisma.caseClientIntakeRevision.findMany({ where: { caseId } });
    expect(archived.map(r => r.fingerprint)).to.deep.equal(["historical"]);
    expect(JSON.stringify(archived[0]?.data)).to.contain("The court charged £912.");
  });

  it("compares the live document revision inside the final write even when the prior snapshot has not changed", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);
    const workspace = await ClientCaseSvc.workspaceFor(userId, "Client");
    const doc = await prisma.document.create({ data: { caseId, organizationId: workspace.id, userId, name: "Studio receipt", ragStatus: "READY", extractionRevision: "old" } });
    try {
      const expectedDocuments = (await ClientIntakeRepo.findCaseForIntake(caseId))!.documents;
      const data = await ClientIntakeSvc.get(workspace, caseId);
      await prisma.document.update({ where: { id: doc.id }, data: { extractionRevision: "new" } });
      expect(await ClientIntakeRepo.saveResult(caseId, { data, fingerprint: "old" }, null, expectedDocuments)).to.equal(false);
      expect(await ClientIntakeRepo.find(caseId)).to.be.null;
      const corrected = (await ClientIntakeRepo.findCaseForIntake(caseId))!.documents;
      const message = await prisma.intakeMessage.create({ data: { caseId, userId, role: "user", content: "Corrected recording." } });
      const oldDigest = crypto.createHash("sha256").update("Original recording.").digest("hex");
      expect(await ClientIntakeRepo.saveResult(caseId, { data, fingerprint: "old voice message",
        messageDigests: { [message.id]: oldDigest } }, null, corrected)).to.equal(false);
      await prisma.document.update({ where: { id: doc.id }, data: { caseId: null } });
      expect(await ClientIntakeRepo.saveResult(caseId, { data, fingerprint: "new" }, null, corrected)).to.equal(false);
    } finally { await prisma.document.delete({ where: { id: doc.id } }); }
  });

  it("rejects a userId that belongs to a lawyer account, not a client", async () => {
    const lawyerId = await seedClient(createdUserIds, "LAWYER");
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId: lawyerId, title: "x" });

    expect(res.status).to.equal(403);
  });

  it("rejects a caseId that belongs to a different user's workspace", async () => {
    const userId = await seedClient(createdUserIds);
    await seedCase(userId);
    const otherUserId = await seedClient(createdUserIds);
    const otherCaseId = await seedCase(otherUserId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${otherCaseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId, title: "x" });

    expect(res.status).to.equal(404);
    const unchanged = await prisma.case.findUniqueOrThrow({
      where: { id: otherCaseId },
      select: { userId: true, caseName: true },
    });
    expect(unchanged).to.deep.equal({ userId: otherUserId, caseName: "Placeholder case" });
  });

  it("rejects a missing or wrong x-api-key", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const noKey = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .send({ userId, title: "x" });
    expect(noKey.status).to.equal(401);

    const wrongKey = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", "wrong-key")
      .send({ userId, title: "x" });
    expect(wrongKey.status).to.equal(401);
  });

  it("rejects the legacy singular area field instead of silently ignoring it", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId, area: "EMPLOYMENT" });

    expect(res.status).to.equal(400);
  });

  it("rejects a body with no real case-detail field, even though userId alone would satisfy min(1)", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId });

    expect(res.status).to.equal(400);
  });

});
