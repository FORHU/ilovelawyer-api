import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import DocumentNoteRepo, { confirmedDocumentNote, noteReviewOf, openDocumentNote } from "../src/repositories/document-note.repository";
import { reviewDocumentNote } from "../src/services/client-note-review.service";
import { noteDecisionSchema } from "../src/validation/client-case.validation";

const db = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(db.hostname) && /^\/(qa_143_[a-z0-9_]+|yza_143_note_preview)$/.test(db.pathname);

describe("source note review", () => {
  it("validates explicit actions and never promotes legacy text of unknown provenance", () => {
    assert.equal(noteDecisionSchema.validate({ action: "EDIT", revision: 1, note: "  Correction  " }).value.note, "Correction");
    for (const payload of [{ action: "ACCEPT", revision: 0, note: "spoof" }, { action: "EDIT", revision: 0 }, { action: "MANUAL", revision: 0, note: " " }, { action: "DECLINE" }, { action: "ACCEPT", revision: -1 }]) assert(noteDecisionSchema.validate(payload).error);
    assert.equal(confirmedDocumentNote({ id: "x", clientNote: "unattributed" }), null);
    assert.equal(confirmedDocumentNote({ id: "x", clientNoteBy: "AI", clientNote: "unreviewed" }), null);
    assert.equal(noteReviewOf({ id: "x", clientNoteBy: "CLIENT", clientNote: "legacy" }).status, "MANUAL");
  });

  (isolated ? it : it.skip)("persists owner decisions, retries, provenance and the original across late AI writes", async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "KR" }, update: {} });
    const name = randomUUID();
    const user = await prisma.user.create({ data: { username: name, email: `${name}@fixture.invalid`, tenantId: tenant.id } });
    const org = await prisma.organization.create({ data: { name, slug: name, tenantId: tenant.id, createdById: user.id, isPersonal: true } });
    const ws = { id: org.id, role: "OWNER", tenantCode: "KR" } as const;
    const matter = await prisma.case.create({ data: { caseName: name, userId: user.id, organizationId: org.id } });
    const data = { name: "transfer.jpg", caseId: matter.id, organizationId: org.id, userId: user.id };
    for (const action of ["ACCEPT", "EDIT", "DECLINE", "MANUAL"] as const) {
      // Old versions stored the generated suggestion directly in clientNote.
      const d = await prisma.document.create({ data: { ...data, clientNote: "March 2", clientNoteBy: "AI" } });
      const input = { action, revision: 0, ...((action === "EDIT" || action === "MANUAL") && { note: "March 4" }) };
      await assert.rejects(reviewDocumentNote({ ...ws, id: randomUUID() }, matter.id, d.id, input), { statusCode: 404 });
      await assert.rejects(reviewDocumentNote(ws, randomUUID(), d.id, input), { statusCode: 404 });
      const [one, two] = await Promise.all([reviewDocumentNote(ws, matter.id, d.id, input), reviewDocumentNote(ws, matter.id, d.id, input)]);
      assert.deepEqual(one, two);
      assert.equal(one.noteReview.revision, 1);
      assert.equal(one.noteReview.sourceDocumentId, d.id);
      assert.equal(one.noteReview.suggestion, "March 2");
      assert.equal(one.noteReview.suggestionDecision, action === "ACCEPT" ? "ACCEPTED" : action === "EDIT" ? "EDITED" : "DECLINED");
      await assert.rejects(reviewDocumentNote(ws, matter.id, d.id, { action: "MANUAL", revision: 0, note: "stale" }), { statusCode: 409 });
      assert.equal(await DocumentNoteRepo.saveDraft(d.id, "late AI"), false);
      const stored = await prisma.document.findUniqueOrThrow({ where: { id: d.id } });
      assert.equal(stored.name, data.name);
      assert.equal(openDocumentNote(stored.noteSuggestion), "March 2");
      if (process.env.FIELD_ENCRYPTION_ENABLED === "true") assert.match(stored.noteSuggestion!, /^enc1:/);
      const projection = confirmedDocumentNote(stored);
      if (action === "DECLINE") {
        assert.equal(projection, null);
        const manual = await reviewDocumentNote(ws, matter.id, d.id, { action: "MANUAL", revision: 1, note: "Client account" });
        assert.equal(manual.noteReview.suggestionDecision, "DECLINED");
        assert.equal(manual.note, "Client account");
      } else {
        assert.equal(projection?.note, action === "ACCEPT" ? "March 2" : "March 4");
        assert.equal(projection?.noteBy, action === "ACCEPT" ? "AI" : "CLIENT");
        assert.equal(projection?.noteDisposition, one.noteReview.status);
      }
    }
    const unknown = await prisma.document.create({ data: { ...data, clientNote: "Older note without an author" } });
    assert.equal(await DocumentNoteRepo.saveDraft(unknown.id, "AI replacement"), false);
    const plain = await prisma.document.create({ data });
    await reviewDocumentNote(ws, matter.id, plain.id, { action: "MANUAL", revision: 0, note: "Typed without AI" });
    assert.equal(await DocumentNoteRepo.saveDraft(plain.id, "late AI"), false);
  });
});
