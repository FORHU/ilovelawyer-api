/** Feature 15.1: saved prompts. Runs against the real database, creating its own rows. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import { SAVED_PROMPT_BODY_MAX } from "../src/services/saved-prompt.service";

describe("saved prompts: /api/saved-prompts", function () {
  this.timeout(30000);
  const owner = randomUUID();
  const memberA = randomUUID();
  const memberB = randomUUID();
  const outsider = randomUUID();
  const orgId = randomUUID();
  const otherOrgId = randomUUID();
  const users = [owner, memberA, memberB, outsider];
  const as = (userId: string, org: string | null = orgId) => ({
    Authorization: `Bearer ${loginToken(userId, false).accessToken}`,
    ...(org ? { "X-Organization-Id": org } : {}),
  });

  before(async () => {
    const ph = await prisma.tenant.upsert({ where: { code: "PH" }, update: {}, create: { code: "PH", name: "Philippines" } });
    for (const id of users) await prisma.user.create({ data: { id, username: id, email: `${id}@example.com`, name: `Lawyer ${id.slice(0, 4)}`, role: "LAWYER", tenantId: ph.id } });
    await prisma.organization.create({ data: { id: orgId, name: "Prompt Firm", slug: `prompt-${orgId}`, createdById: owner, tenantId: ph.id } });
    await prisma.organization.create({ data: { id: otherOrgId, name: "Other Firm", slug: `prompt-${otherOrgId}`, createdById: outsider, tenantId: ph.id } });
    await prisma.organizationMember.createMany({ data: [
      { organizationId: orgId, userId: owner, role: "OWNER" },
      { organizationId: orgId, userId: memberA, role: "MEMBER" },
      { organizationId: orgId, userId: memberB, role: "MEMBER" },
      { organizationId: otherOrgId, userId: outsider, role: "OWNER" },
    ] });
  });

  after(async () => {
    await prisma.savedPrompt.deleteMany({ where: { userId: { in: users } } });
    await prisma.auditEvent.deleteMany({ where: { actorId: { in: users } } });
    await prisma.organization.deleteMany({ where: { id: { in: [orgId, otherOrgId] } } });
    await prisma.user.deleteMany({ where: { id: { in: users } } });
  });

  it("starts empty", async () => {
    const res = await request(app).get("/api/saved-prompts").set(as(memberA)).expect(200);
    expect(res.body).to.deep.equal([]);
  });

  it("a member's firm prompt shows to the firm with its author, editable by the author and admins only", async () => {
    const created = await request(app).post("/api/saved-prompts").set(as(memberA))
      .send({ title: "Demand letter, 15 days", body: "Draft a demand letter giving 15 days to pay.", scope: "FIRM" }).expect(201);
    expect(created.body).to.deep.include({ scope: "FIRM", canEdit: true });
    const id = created.body.id;

    const seenByB = await request(app).get("/api/saved-prompts").set(as(memberB)).expect(200);
    const row = seenByB.body.find((p: { id: string }) => p.id === id);
    expect(row.author.id).to.equal(memberA);
    expect(row.canEdit).to.equal(false);
    await request(app).patch(`/api/saved-prompts/${id}`).set(as(memberB)).send({ title: "Mine now" }).expect(403);

    const byOwner = await request(app).patch(`/api/saved-prompts/${id}`).set(as(owner)).send({ title: "Demand letter, 15 days to pay" }).expect(200);
    expect(byOwner.body.title).to.equal("Demand letter, 15 days to pay");

    const audit = await prisma.auditEvent.findMany({ where: { action: { startsWith: "savedPrompt." }, actorId: { in: [memberA, owner] } } });
    expect(audit.map((a) => a.action)).to.include.members(["savedPrompt.create", "savedPrompt.update"]);
    for (const a of audit) expect(JSON.stringify(a.payload)).not.to.contain("Demand letter");
  });

  it("a lawyer outside the firm can't list or change its prompts", async () => {
    const firm = await prisma.savedPrompt.findFirst({ where: { organizationId: orgId, scope: "FIRM" } });
    const list = await request(app).get("/api/saved-prompts").set(as(outsider, otherOrgId)).expect(200);
    expect(list.body.map((p: { id: string }) => p.id)).not.to.include(firm!.id);
    await request(app).patch(`/api/saved-prompts/${firm!.id}`).set(as(outsider, otherOrgId)).send({ title: "x" }).expect(404);
    const asOutsiderInFirm = await request(app).get("/api/saved-prompts").set(as(outsider, orgId));
    expect(asOutsiderInFirm.status).to.be.oneOf([403, 404]);
  });

  it("a personal prompt is its author's alone; sharing and unsharing move it", async () => {
    const created = await request(app).post("/api/saved-prompts").set(as(memberB)).send({ title: "Summarise a lease", body: "Summarise the lease terms." }).expect(201);
    const id = created.body.id;
    expect(created.body.scope).to.equal("PERSONAL");
    const seenByA = await request(app).get("/api/saved-prompts").set(as(memberA)).expect(200);
    expect(seenByA.body.map((p: { id: string }) => p.id)).not.to.include(id);
    await request(app).patch(`/api/saved-prompts/${id}`).set(as(owner)).send({ title: "x" }).expect(404);

    await request(app).patch(`/api/saved-prompts/${id}`).set(as(memberB)).send({ scope: "FIRM" }).expect(200);
    const nowShared = await request(app).get("/api/saved-prompts").set(as(memberA)).expect(200);
    expect(nowShared.body.map((p: { id: string }) => p.id)).to.include(id);

    const unshared = await request(app).patch(`/api/saved-prompts/${id}`).set(as(owner)).send({ scope: "PERSONAL" }).expect(200);
    expect(unshared.body.scope).to.equal("PERSONAL");
    const backToB = await prisma.savedPrompt.findUnique({ where: { id } });
    expect(backToB).to.deep.include({ userId: memberB, organizationId: null });
  });

  it("archiving hides it, and the archived list shows it", async () => {
    const created = await request(app).post("/api/saved-prompts").set(as(memberA)).send({ title: "Old", body: "Old prompt." }).expect(201);
    await request(app).post(`/api/saved-prompts/${created.body.id}/archive`).set(as(memberA)).expect(200);
    const live = await request(app).get("/api/saved-prompts").set(as(memberA)).expect(200);
    expect(live.body.map((p: { id: string }) => p.id)).not.to.include(created.body.id);
    const archived = await request(app).get("/api/saved-prompts?archived=true").set(as(memberA)).expect(200);
    expect(archived.body.map((p: { id: string }) => p.id)).to.include(created.body.id);
  });

  it("filters by use and search text", async () => {
    await request(app).post("/api/saved-prompts").set(as(memberA)).send({ title: "Draft instruction", body: "Keep it to two pages.", use: "DRAFT" }).expect(201);
    const drafts = await request(app).get("/api/saved-prompts?use=DRAFT").set(as(memberA)).expect(200);
    expect(drafts.body.every((p: { use: string }) => p.use === "DRAFT")).to.equal(true);
    expect(drafts.body).to.have.length(1);
    const found = await request(app).get("/api/saved-prompts?q=two%20pages").set(as(memberA)).expect(200);
    expect(found.body.map((p: { title: string }) => p.title)).to.deep.equal(["Draft instruction"]);
  });

  it("refuses a body over the limit, an empty title, and a firm prompt outside a firm", async () => {
    await request(app).post("/api/saved-prompts").set(as(memberA)).send({ title: "Long", body: "x".repeat(SAVED_PROMPT_BODY_MAX + 1) }).expect(400);
    await request(app).post("/api/saved-prompts").set(as(memberA)).send({ title: " ", body: "y" }).expect(400);
    const solo = randomUUID();
    const ph = await prisma.tenant.findUniqueOrThrow({ where: { code: "PH" } });
    await prisma.user.create({ data: { id: solo, username: solo, email: `${solo}@example.com`, role: "LAWYER", tenantId: ph.id } });
    users.push(solo);
    await request(app).post("/api/saved-prompts").set(as(solo, null)).send({ title: "Firm", body: "z", scope: "FIRM" }).expect(400);
    const mine = await request(app).post("/api/saved-prompts").set(as(solo, null)).send({ title: "Mine", body: "z" });
    expect(mine.status, JSON.stringify(mine.body)).to.equal(201);
  });
});
