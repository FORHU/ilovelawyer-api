import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import type { ClientWorkspace } from "../src/services/client-case.service";
import References from "../src/services/client-evidence-reference.service";
import { createEvidenceReferenceSchema, patchEvidenceReferenceSchema } from "../src/validation/client-case.validation";

const url = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(url.hostname) && /^\/qa_281_[a-z0-9_]+$/.test(url.pathname);

describe("client evidence reference inputs", () => {
  it("requires a stable create id, a label, and a meaningful versioned edit", () => {
    assert(createEvidenceReferenceSchema.validate({ label: "receipt" }).error);
    assert(createEvidenceReferenceSchema.validate({ id: randomUUID(), label: " " }).error);
    assert(patchEvidenceReferenceSchema.validate({ revision: 1 }).error);
    assert(!patchEvidenceReferenceSchema.validate({ revision: 1, heldBy: null }).error);
  });
});

(isolated ? describe : describe.skip)("held evidence in a dedicated local database", () => {
  it("retains a single identity on retries, rejects stale edits and attaches only an eligible same-case document", async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "KR" }, update: {} });
    const makeCase = async () => {
      const name = randomUUID();
      const user = await prisma.user.create({ data: { username: name, email: `${name}@fixture.invalid`, tenantId: tenant.id } });
      const org = await prisma.organization.create({ data: { tenantId: tenant.id, createdById: user.id, isPersonal: true, name, slug: name } });
      const matter = await prisma.case.create({ data: { userId: user.id, organizationId: org.id, caseName: name } });
      const workspace: ClientWorkspace = { id: org.id, role: "OWNER", tenantCode: "KR" };
      return { id: matter.id, workspace, user };
    };
    const owner = await makeCase();
    const other = await makeCase();
    const id = randomUUID();
    const fields = { label: "March receipt", heldBy: "Witness Lee", note: "Original on paper" };
    const add = () => References.add(owner.workspace, owner.id, id, fields);
    const [first, second] = await Promise.all([add(), add()]);
    assert.deepEqual(first, second);
    assert.equal(first.state, "AWAITING_ORIGINAL");
    assert.equal(first.heldBy, fields.heldBy);
    await assert.rejects(References.list(other.workspace, owner.id));
    await assert.rejects(References.update(other.workspace, owner.id, id, { revision: 1, label: "invalid" }));
    const makeDoc = (matter: typeof owner, fileId?: string) => prisma.document.create({ data: {
      name: "receipt.png", userId: matter.user.id, caseId: matter.id, organizationId: matter.workspace.id, fileId, ragStatus: "FAILED",
    } });
    const file = await prisma.file.create({ data: { s3Key: `qa/${randomUUID()}` } });
    const foreignDoc = await makeDoc(other, file.id);
    await assert.rejects(References.update(owner.workspace, owner.id, id, { revision: 1, documentId: foreignDoc.id }));
    const noFile = await makeDoc(owner);
    const noKey = await prisma.file.create({ data: { filename: "missing.png" } });
    const noKeyDoc = await makeDoc(owner, noKey.id);
    for (const invalid of [noFile, noKeyDoc]) {
      await assert.rejects(References.update(owner.workspace, owner.id, id, { revision: 1, documentId: invalid.id }));
    }
    const doc = await makeDoc(owner, file.id);
    const attached = await References.update(owner.workspace, owner.id, id, { revision: 1, documentId: doc.id, note: "Received" });
    assert.equal(attached.state, "ATTACHED");
    assert.equal(attached.documentId, doc.id);
    await assert.rejects(References.update(owner.workspace, owner.id, id, { revision: 1, heldBy: null }));
    assert.deepEqual(await add(), attached);
    assert.deepEqual(await References.list(owner.workspace, owner.id), [attached]);
    await prisma.file.update({ where: { id: file.id }, data: { fileStatus: "FOR_DELETION" } });
    const [retiring] = await References.list(owner.workspace, owner.id);
    assert.equal(retiring.state, "UNAVAILABLE");
    assert.equal(retiring.documentId, null);
    await assert.rejects(References.update(owner.workspace, owner.id, id, { revision: attached.revision, documentId: doc.id }));
    await prisma.file.update({ where: { id: file.id }, data: { fileStatus: "ACTIVE" } });
    assert.deepEqual(await References.list(owner.workspace, owner.id), [attached]);
    await prisma.document.update({ where: { id: doc.id }, data: { status: "ARCHIVED" } });
    const [archived] = await References.list(owner.workspace, owner.id);
    assert.equal(archived.state, "UNAVAILABLE");
    assert.equal(archived.documentId, null);
    await prisma.document.delete({ where: { id: doc.id } });
    const [removed] = await References.list(owner.workspace, owner.id);
    assert.equal(removed.state, "UNAVAILABLE");
    assert.equal(removed.documentId, null);
    const detached = await References.update(owner.workspace, owner.id, id, { revision: attached.revision, documentId: null });
    assert.equal(detached.state, "AWAITING_ORIGINAL");
    if (process.env.FIELD_ENCRYPTION_ENABLED === "true") {
      const stored = await prisma.clientEvidenceReference.findUniqueOrThrow({ where: { caseId_id: { caseId: owner.id, id } } });
      assert(stored.heldBy?.startsWith("enc1:"));
      assert(stored.label.startsWith("enc1:"));
      assert(stored.note?.startsWith("enc1:"));
    }
  }).timeout(30000);
});
