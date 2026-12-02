import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import { purgeFlaggedFiles } from "../src/queues/file-cleanup.queue";

// The purge scans every flagged File, so it runs only against a dedicated localhost fixture.
const database = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const local = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/qa_71[45]_[a-z0-9_]+$/.test(database.pathname);

(local ? describe : describe.skip)("flagged file purge in a disposable database", () => {
  const now = new Date();
  const old = new Date(now.getTime() - 25 * 3_600_000);
  const recent = new Date(now.getTime() - 3_600_000);
  const flagged = (s3Key: string | null, deletedAt: Date) => prisma.file.create({ data: { s3Key, fileStatus: "FOR_DELETION", deletedAt } });

  it("removes unreferenced files flagged over 24 hours ago and keeps the rest", async () => {
    const suffix = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, create: { code: "PH", name: "PH" }, update: {} });
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id } });
    const organization = await prisma.organization.create({ data: { createdById: user.id, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
    const matter = await prisma.case.create({ data: { userId: user.id, organizationId: organization.id, caseName: "Fixture" } });

    const orphan = await flagged(`documents/cases/${matter.id}/${suffix}-orphan`, old);
    const young = await flagged(`documents/cases/${matter.id}/${suffix}-young`, recent);
    const linked = await flagged(`documents/cases/${matter.id}/${suffix}-linked`, old);
    await prisma.document.create({ data: { userId: user.id, organizationId: organization.id, caseId: matter.id, fileId: linked.id, name: "Fixture" } });
    const voice = await flagged(`voice-messages/${matter.id}/${suffix}.webm`, old);
    await prisma.intakeMessage.create({ data: { caseId: matter.id, role: "user", content: "Fixture", audioKey: voice.s3Key } });
    const keyless = await flagged(null, old);

    const removed: string[] = [];
    await purgeFlaggedFiles(async key => { removed.push(key); }, now);

    const mine = [orphan, young, linked, voice, keyless].map(f => f.s3Key);
    assert.deepEqual(removed.filter(k => mine.includes(k)), [orphan.s3Key]);
    const left = await prisma.file.findMany({ where: { id: { in: [orphan, young, linked, voice, keyless].map(f => f.id) } }, select: { id: true } });
    assert.deepEqual(left.map(f => f.id).sort(), [young.id, linked.id, voice.id].sort());
  });

  it("keeps the row when S3 deletion fails and removes it on the next run", async () => {
    const file = await flagged(`documents/cases/fixture/${randomUUID()}`, old);
    await purgeFlaggedFiles(async key => { if (key === file.s3Key) throw new Error("S3 unavailable"); }, now);
    assert.equal((await prisma.file.findUniqueOrThrow({ where: { id: file.id } })).fileStatus, "FOR_DELETION");

    const removed: string[] = [];
    await purgeFlaggedFiles(async key => { removed.push(key); }, now);
    assert.ok(removed.includes(file.s3Key!));
    assert.equal(await prisma.file.count({ where: { id: file.id } }), 0);
  });
});
