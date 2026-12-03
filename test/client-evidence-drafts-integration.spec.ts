import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import { openDocumentNote } from "../src/repositories/document-note.repository";
import * as s3 from "../src/utils/s3";
import ClientEvidenceDraftSvc from "../src/services/client-evidence-draft.service";
import type { ClientWorkspace } from "../src/services/client-case.service";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import { purgeExpiredUploadGrants } from "../src/queues/file-cleanup.queue";

const database = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/qa_195_[a-z0-9_]+$/.test(database.pathname);

(isolated ? describe : describe.skip)("pending client evidence in an isolated database", () => {
  it("isolates cards and owners, serializes simultaneous Done, and cleans abandoned or invalid bytes without removing confirmed or legacy files", async () => {
    const suffix = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, create: { code: "PH", name: "PH" }, update: {} });
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id } });
    const organization = await prisma.organization.create({ data: { createdById: user.id, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
    const workspace: ClientWorkspace = { id: organization.id, role: "OWNER", tenantCode: "PH" };
    const matter = await prisma.case.create({ data: { userId: user.id, organizationId: organization.id, caseName: "Draft evidence fixture" } });
    const caseId = matter.id;
    const gap = await prisma.caseMissingEvidence.create({ data: { caseId, label: "Agreement", severity: "MINOR", filledByDocumentId: "legacy-pointer" } });
    const objects = new Map<string, Buffer>();
    const restore: (() => void)[] = [];
    const stub = (obj: object, key: string, replacement: unknown) => {
      const module = obj as Record<string, unknown>;
      const original = module[key]; module[key] = replacement; restore.push(() => { module[key] = original; });
    };
    try {
      stub(s3, "getPresignedUploadUrl", async (key: string) => `test://${key}`);
      stub(s3, "getObjectHead", async (key: string) => { assert(objects.has(key)); return objects.get(key)!; });
      stub(s3, "copyS3Object", async (src: string, dst: string) => { objects.set(dst, Buffer.from(objects.get(src)!)); });
      stub(s3, "s3UrlForKey", (key: string) => `test://${key}`);
      stub(DocumentExtractionQueue, "enqueue", () => undefined);
      const stage = async (name: string, bytes: string, suggestionId?: string) => {
        const grant = await ClientEvidenceDraftSvc.start(workspace, user.id, caseId,
          { filename: name, contentType: "application/pdf", fileSize: bytes.length }, "FILE", suggestionId);
        objects.set(grant.key, Buffer.from(bytes));
        await ClientEvidenceDraftSvc.uploaded(workspace, user.id, caseId, grant.id);
        return grant;
      };
      const valid = await stage("agreement.pdf", "%PDF-1.4", gap.id);
      const invalid = await stage("broken.pdf", "bad body", gap.id);
      const abandoned = await stage("unused.pdf", "%PDF-1.4");
      await ClientEvidenceDraftSvc.remove(workspace, user.id, caseId, abandoned.id);
      assert.deepEqual((await ClientEvidenceDraftSvc.list(workspace, user.id, caseId)).map(d => d.id).sort(), [valid.id, invalid.id].sort());
      assert.equal(await prisma.document.count({ where: { caseId } }), 0);
      await assert.rejects(ClientEvidenceDraftSvc.confirm(workspace, randomUUID(), caseId, valid.id));
      await assert.rejects(ClientEvidenceDraftSvc.confirm(workspace, user.id, caseId, abandoned.id));
      const note = "Witness confirmed the payment on March 5";
      await assert.rejects(ClientEvidenceDraftSvc.setNote(workspace, randomUUID(), caseId, valid.id, note));
      await ClientEvidenceDraftSvc.setNote(workspace, user.id, caseId, valid.id, note);
      const [reopened] = (await ClientEvidenceDraftSvc.list(workspace, user.id, caseId)).filter((d) => d.id === valid.id);
      assert.equal(reopened.note, note);
      const staged = await prisma.documentUploadGrant.findUniqueOrThrow({ where: { key: valid.key } });
      if (process.env.FIELD_ENCRYPTION_ENABLED === "true") assert(staged.pendingClientNote?.startsWith("enc1:"));
      const submit = () => ClientEvidenceDraftSvc.confirm(workspace, user.id, caseId, valid.id);
      const ids = await Promise.all([submit(), submit()]);
      assert.equal(ids[0].id, ids[1].id);
      await assert.rejects(ClientEvidenceDraftSvc.confirm(workspace, user.id, caseId, invalid.id));
      assert.deepEqual(await submit(), ids[0]);
      const replayed = await ClientEvidenceDraftSvc.uploaded(workspace, user.id, caseId, valid.id);
      assert.equal(replayed.id, valid.id);
      assert.equal(replayed.note, note);
      await assert.rejects(ClientEvidenceDraftSvc.uploaded(workspace, user.id, caseId, abandoned.id), { code: "EVIDENCE_DRAFT_UNAVAILABLE" });
      assert.equal(await prisma.document.count({ where: { caseId } }), 1);
      assert.equal((await prisma.caseMissingEvidence.findUniqueOrThrow({ where: { id: gap.id } })).filledByDocumentId, "legacy-pointer");
      const document = await prisma.document.findUniqueOrThrow({ where: { id: ids[0].id }, include: { file: true } });
      assert.equal(document.clientNoteBy, "CLIENT");
      assert.equal(openDocumentNote(document.clientNote), note);
      assert.equal(document.clientNote, staged.pendingClientNote);
      await assert.rejects(ClientEvidenceDraftSvc.setNote(workspace, user.id, caseId, valid.id, "late change"));
      assert.equal(document.evidenceSuggestionId, gap.id);
      assert.equal(document.evidenceSource, "FILE");
      const finalKey = document.file!.s3Key!;
      objects.set(valid.key, Buffer.from("later browser PUT"));
      assert.equal(objects.get(finalKey)?.toString(), "%PDF-1.4");
      const legacyKey = `documents/cases/${caseId}/legacy.pdf`;
      objects.set(legacyKey, Buffer.from("existing"));
      await prisma.documentUploadGrant.create({ data: { key: legacyKey, caseId, userId: user.id, filename: "legacy.pdf", contentType: "application/pdf", fileSize: 8, expiresAt: new Date(0) } });
      await prisma.documentUploadGrant.updateMany({ where: { caseId }, data: { expiresAt: new Date(0) } });
      await purgeExpiredUploadGrants(async key => { objects.delete(key); });
      assert.equal(await prisma.documentUploadGrant.count({ where: { caseId } }), 0);
      assert.deepEqual([...objects.keys()].sort(), [legacyKey, finalKey].sort());
    } finally { for (const undo of restore.reverse()) undo(); }
  }).timeout(30_000);
});
