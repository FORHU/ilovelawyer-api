import { expect } from "chai";
import request from "supertest";
import crypto from "crypto";
import { describe, it, before, after } from "mocha";
import app from "../src/app";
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

  it("writes the real case details chat-wonder's create_case tool drafted", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({
        userId,
        title: "Dismissed after whistleblowing disclosure",
        areas: ["EMPLOYMENT"],
        ukJurisdiction: "England and Wales",
        side: "CLAIMANT",
        notes: "Raised a concern about safety, dismissed two weeks later.",
      });

    expect(res.status).to.equal(200);
    expect(res.body.title).to.equal("Dismissed after whistleblowing disclosure");
    expect(res.body.side).to.equal("CLAIMANT");
  });

  it("keeps tool-only participant proposals separate from the client's roster and roster edit time", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);
    await prisma.party.create({ data: { caseId, name: "Manual Ltd", designation: "Opposing party" } });
    const original = await prisma.case.findUniqueOrThrow({ where: { id: caseId }, select: { clientPartiesUpdatedAt: true } });
    const patch = (name: string) => request(app).patch(`/api/v1/intake-cases/${caseId}`).set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId, others: [{ name, role: "Opposing party" }] });
    const schedule = ClientIntakeSvc.scheduleAuto;
    try {
      ClientIntakeSvc.scheduleAuto = async () => {};
      expect((await patch("First draft")).status).to.equal(200);
      const result = await patch("Revised draft");
      expect(result.status).to.equal(200);
      expect(result.body.others.map((p: any) => p.name)).to.deep.equal(["Manual Ltd"]);
      const rows = await prisma.party.findMany({ where: { caseId }, orderBy: { name: "asc" } });
      expect(rows.map(p => [p.name, p.intakeToolDraft])).to.deep.equal([["Manual Ltd", false], ["Revised draft", true]]);
      const current = await prisma.case.findUniqueOrThrow({ where: { id: caseId }, select: { clientPartiesUpdatedAt: true } });
      expect(current).to.deep.equal(original);
    } finally { ClientIntakeSvc.scheduleAuto = schedule; }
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

  it("accepts setting clientSide on a case with none yet, without erroring", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId, side: "CLAIMANT" });

    expect(res.status).to.equal(200);
    expect(res.body.side).to.equal("CLAIMANT");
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

  it("leaves every other field untouched on a partial payload", async () => {
    const userId = await seedClient(createdUserIds);
    const caseId = await seedCase(userId);

    const res = await request(app)
      .patch(`/api/v1/intake-cases/${caseId}`)
      .set("x-api-key", CHAT_WONDER_API_KEY)
      .send({ userId, title: "New title" });

    expect(res.status).to.equal(200);
    expect(res.body.title).to.equal("New title");
    expect(res.body.areas.map((a: { code: string }) => a.code)).to.deep.equal(["EMPLOYMENT"]);
    expect(res.body.ukJurisdiction).to.equal("England and Wales");
  });

  describe("where the case is (#973)", () => {
    it("sets the part of the UK on a case started from the first message", async () => {
      const userId = await seedClient(createdUserIds);
      const caseId = await seedCase(userId, null);

      const res = await request(app)
        .patch(`/api/v1/intake-cases/${caseId}`)
        .set("x-api-key", CHAT_WONDER_API_KEY)
        .send({ userId, ukJurisdiction: "England and Wales", where: "Manchester" });

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ ukJurisdiction: "England and Wales", outsideUk: false, where: "Manchester" });
    });

    it("ignores a null part of the UK rather than calling the case outside the UK", async () => {
      const userId = await seedClient(createdUserIds);
      const caseId = await seedCase(userId);

      const res = await request(app)
        .patch(`/api/v1/intake-cases/${caseId}`)
        .set("x-api-key", CHAT_WONDER_API_KEY)
        .send({ userId, title: "New title", ukJurisdiction: null });

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ title: "New title", ukJurisdiction: "England and Wales", outsideUk: false });
    });

    it("drops chat-wonder's outside the UK, which is no longer offered, and leaves the place not known yet", async () => {
      const userId = await seedClient(createdUserIds);
      const caseId = await seedCase(userId, null);

      const res = await request(app)
        .patch(`/api/v1/intake-cases/${caseId}`)
        .set("x-api-key", CHAT_WONDER_API_KEY)
        .send({ userId, outsideUk: true });

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ ukJurisdiction: null, outsideUk: false });
    });

    it("still saves the rest of what chat-wonder drafted alongside outside the UK", async () => {
      const userId = await seedClient(createdUserIds);
      const caseId = await seedCase(userId, null);

      const res = await request(app)
        .patch(`/api/v1/intake-cases/${caseId}`)
        .set("x-api-key", CHAT_WONDER_API_KEY)
        .send({ userId, title: "New title", ukJurisdiction: "Scotland", outsideUk: true });

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ title: "New title", ukJurisdiction: "Scotland", outsideUk: false });
    });
  });

  describe("a KR client's case (Chat Wonder's intake_kr)", () => {
    it("drops the UK's place fields and keeps the town, so a model slip never writes a UK region onto a Korean case", async () => {
      const userId = await seedClient(createdUserIds);
      // The client signed up on the KR site: their workspace (made by seedCase) is a KR one.
      await prisma.user.update({ where: { id: userId }, data: { tenant: { connect: { code: "KR" } } } });
      const caseId = await seedCase(userId, null);
      expect((await ClientCaseSvc.workspaceFor(userId, "Sam Client")).tenantCode).to.equal("KR");

      const res = await request(app)
        .patch(`/api/v1/intake-cases/${caseId}`)
        .set("x-api-key", CHAT_WONDER_API_KEY)
        .send({ userId, ukJurisdiction: "England and Wales", where: "서울 강남구" });

      expect(res.status).to.equal(200);
      expect(res.body).to.include({ ukJurisdiction: null, outsideUk: false, where: "서울 강남구" });
    });
  });
});
