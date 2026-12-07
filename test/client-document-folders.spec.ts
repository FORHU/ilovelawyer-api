import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import { TENANT_CODES, type TenantCode } from "../src/types/tenant-code";
import prisma from "../src/lib/prisma";
import DocumentRepo from "../src/repositories/document.repository";
import ClientCases from "../src/services/client-case.service";
import Folders from "../src/services/client-document-folder.service";
import Evidence from "../src/services/client-evidence.service";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import * as s3 from "../src/utils/s3";

const db = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(db.hostname) && /^\/qa_281_[a-z0-9_]+$/.test(db.pathname);

async function fixture(code: TenantCode) {
  const tenant = await prisma.tenant.upsert({ where: { code }, create: { code, name: code }, update: {} });
  const name = randomUUID();
  const user = await prisma.user.create({ data: { username: name, email: `${name}@fixture.invalid`, tenantId: tenant.id } });
  const org = await prisma.organization.create({ data: { name, slug: name, tenantId: tenant.id, createdById: user.id, isPersonal: true } });
  const matter = await prisma.case.create({ data: { caseName: name, userId: user.id, organizationId: org.id } });
  return { caseId: matter.id, userId: user.id, organizationId: org.id, workspace: { id: org.id, role: "OWNER" as const, tenantCode: code } };
}

for (const code of TENANT_CODES) {
  (isolated ? describe : describe.skip)(`${code} client case document folders on PostgreSQL`, () => {
    const otherCode = TENANT_CODES.find(tenant => tenant !== code)!;
    it("serializes case-insensitive creates and scopes empty folders to the live personal case", async () => {
      const owner = await fixture(code);
      const other = await fixture(code);
      const foreign = await fixture(otherCode);
      const results = await Promise.allSettled(["Receipts", "receipts"].map(name => Folders.create(owner.workspace, owner.userId, owner.caseId, name)));
      assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
      const rejected = results.find(r => r.status === "rejected");
      assert(rejected?.status === "rejected" && rejected.reason.statusCode === 409);
      assert.equal((await Folders.list(owner.workspace, owner.caseId)).folders.length, 1);
      assert.deepEqual(await Folders.list(other.workspace, other.caseId), { folders: [] });
      for (const [workspace, caseId] of [[other.workspace, owner.caseId], [foreign.workspace, owner.caseId], [{ ...owner.workspace, tenantCode: otherCode }, owner.caseId]] as const) {
        await assert.rejects(Folders.list(workspace, caseId), { statusCode: 404 });
        await assert.rejects(Folders.create(workspace, owner.userId, caseId, "Private"), { statusCode: 404 });
      }
      const sample = "ID 900101-1234567";
      assert.deepEqual(await Folders.create(owner.workspace, owner.userId, owner.caseId, sample), { name: code === "KR" ? "ID 900101-*******" : sample });
      for (const data of [{ status: "ARCHIVED" as const }, { status: "ACTIVE" as const, clientPurgeAt: new Date() }]) {
        await prisma.case.update({ where: { id: owner.caseId }, data });
        await assert.rejects(Folders.list(owner.workspace, owner.caseId), { statusCode: 404 });
        await assert.rejects(Folders.create(owner.workspace, owner.userId, owner.caseId, "Late folder"), { statusCode: 404 });
      }
      await prisma.case.delete({ where: { id: owner.caseId } });
      assert.equal(await prisma.folder.count({ where: { caseId: owner.caseId } }), 0);
    });

    it("keeps the client's folders after their last document moves or is removed (Folder, since phase 2)", async () => {
      const { workspace, caseId, userId, organizationId } = await fixture(code);
      const doc = await prisma.document.create({ data: { name: "receipt.pdf", caseId, userId, organizationId } });
      const wrongTenant = { ...workspace, tenantCode: otherCode };
      await assert.rejects(Evidence.categorizeDocuments(wrongTenant, userId, caseId, [doc.id], "wrong"), { statusCode: 404 });
      assert.equal(await DocumentRepo.updateCategory(doc.id, "Automatic"), "Automatic");
      await Evidence.categorizeDocuments(workspace, userId, caseId, [doc.id], "Client selection");
      assert.deepEqual(await Evidence.categorizeDocuments(workspace, userId, caseId, [doc.id], null), { count: 1, category: null });
      assert.equal(await DocumentRepo.updateCategory(doc.id, "Late classifier"), null);
      const after = await prisma.document.findUniqueOrThrow({ where: { id: doc.id } });
      assert.equal(after.category, null);
      assert.equal(after.folderId, null);
      await prisma.document.delete({ where: { id: doc.id } });
      // A category the AI wrote straight to the row makes no folder by itself any more: extraction
      // files it into an AI folder (FolderSvc.fileByCategory). The client's own choice stays.
      assert.deepEqual(await Folders.list(workspace, caseId), { folders: ["Client selection"] });
    });

    it("confirms a granted upload with its selected folder and rejects a replay", async () => {
      const { workspace, caseId, userId } = await fixture(code);
      const data = { key: `documents/cases/${caseId}/${randomUUID()}.pdf`, name: "receipt.pdf", contentType: "application/pdf", fileSize: 8, category: "Receipts" };
      await prisma.documentUploadGrant.create({ data: { key: data.key, userId, caseId, filename: data.name, contentType: data.contentType, fileSize: data.fileSize, expiresAt: new Date(Date.now() + 60000) } });
      const storage = s3 as unknown as { getObjectHead: typeof s3.getObjectHead; s3UrlForKey: typeof s3.s3UrlForKey };
      const originalHead = storage.getObjectHead, originalUrl = storage.s3UrlForKey, originalEnqueue = DocumentExtractionQueue.enqueue;
      try {
        storage.getObjectHead = async () => Buffer.from("%PDF-1.4");
        storage.s3UrlForKey = key => `test://${key}`;
        DocumentExtractionQueue.enqueue = () => undefined;
        const confirm = () => ClientCases.addDocument(workspace, userId, caseId, data);
        await assert.rejects(ClientCases.addDocument({ ...workspace, tenantCode: otherCode }, userId, caseId, data), { statusCode: 404 });
        assert.equal(await prisma.documentUploadGrant.count({ where: { key: data.key } }), 1);
        const doc = await confirm();
        assert.equal(doc.category, data.category);
        assert.equal((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).clientCategorySet, true);
        assert.deepEqual(await Folders.list(workspace, caseId), { folders: [data.category] });
        const folder = await prisma.folder.findFirstOrThrow({ where: { caseId, parentId: null, name: data.category } });
        assert.equal((await prisma.document.findUniqueOrThrow({ where: { id: doc.id } })).folderId, folder.id);
        await assert.rejects(confirm(), { statusCode: 400 });
        assert.equal(await prisma.document.count({ where: { caseId } }), 1);
      } finally {
        storage.getObjectHead = originalHead;
        storage.s3UrlForKey = originalUrl;
        DocumentExtractionQueue.enqueue = originalEnqueue;
      }
    });
  });
}
