import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import DocumentRepo from "../src/repositories/document.repository";
import Evidence from "../src/services/client-evidence.service";
import { bulkDocumentCategorySchema } from "../src/validation/client-case.validation";

const db = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(db.hostname) && /^\/qa_281_[a-z0-9_]+$/.test(db.pathname);

describe("bulk document category inputs", () => {
  it("accepts unique ids beyond the first page and rejects repeated ids, blank labels and empty selections", () => {
    const documentIds = Array.from({ length: 35 }, () => randomUUID());
    assert.equal(bulkDocumentCategorySchema.validate({ documentIds, category: "  Receipts " }).value.category, "Receipts");
    for (const payload of [{ documentIds: [], category: "A" }, { documentIds: [documentIds[0], documentIds[0]], category: "A" }, { documentIds, category: " " }]) {
      assert(bulkDocumentCategorySchema.validate(payload).error);
    }
  });
});

(isolated ? describe : describe.skip)("category changes in an isolated case", () => {
  it("updates only selected active documents and rolls back everything when any id is unavailable", async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "KR" }, update: {} });
    const name = randomUUID();
    const user = await prisma.user.create({ data: { username: name, email: `${name}@fixture.invalid`, tenantId: tenant.id } });
    const org = await prisma.organization.create({ data: { name, slug: name, tenantId: tenant.id, createdById: user.id, isPersonal: true } });
    const workspace = { id: org.id, role: "OWNER", tenantCode: "KR" } as const;
    const caseData = { organizationId: org.id, userId: user.id, caseName: name };
    const matter = await prisma.case.create({ data: caseData });
    const second = await prisma.case.create({ data: caseData });
    const ids = Array.from({ length: 35 }, () => randomUUID());
    const data = { caseId: matter.id, userId: user.id, organizationId: org.id, name: "same.pdf", clientNote: "original note" };
    await prisma.document.createMany({ data: ids.map((id) => ({ ...data, id })) });
    const other = await prisma.document.create({ data: { ...data, caseId: second.id } });
    const archived = await prisma.document.create({ data: { ...data, status: "ARCHIVED" } });
    const update = (documentIds: string[]) => Evidence.categorizeDocuments(workspace, user.id, matter.id, documentIds, "Receipts");
    const outsideWorkspace = await prisma.document.create({ data: { ...data, organizationId: null } });
    for (const hidden of [other, archived, outsideWorkspace]) await assert.rejects(update([...ids, hidden.id]), { statusCode: 404 });
    await assert.rejects(Evidence.categorizeDocuments({ ...workspace, id: randomUUID() }, user.id, matter.id, ids, "Receipts"), { statusCode: 404 });
    assert.equal(await prisma.document.count({ where: { caseId: matter.id, category: "Receipts" } }), 0);
    assert.deepEqual(await update(ids), { count: ids.length, category: "Receipts" });
    assert.deepEqual(await update(ids), { count: ids.length, category: "Receipts" });
    // A classifier that began before the bulk edit must not overwrite the client's category.
    assert.equal(await DocumentRepo.updateCategory(ids[0], "AI guess"), "Receipts");
    assert.equal(await prisma.document.count({ where: { id: { in: ids }, category: "Receipts", clientNote: data.clientNote } }), ids.length);
  });
});
