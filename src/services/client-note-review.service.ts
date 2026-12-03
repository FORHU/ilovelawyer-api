import prisma from "../lib/prisma";
import { noteFields, noteReviewOf, openDocumentNote, sealDocumentNote } from "../repositories/document-note.repository";
import HttpError from "../utils/http-error";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import type { ClientWorkspace } from "./client-case.service";

export type NoteAction = "ACCEPT" | "EDIT" | "DECLINE" | "MANUAL";
export interface NoteDecision { action: NoteAction; revision?: number; note?: string }
const statuses = { ACCEPT: "ACCEPTED", EDIT: "EDITED", DECLINE: "DECLINED", MANUAL: "MANUAL" } as const;
const conflict = () => new HttpError("The note has changed. Reload and try again.", 409, "NOTE_REVIEW_CONFLICT");

export async function reviewDocumentNote(workspace: ClientWorkspace, caseId: string, id: string, input: NoteDecision) {
  return prisma.$transaction(async tx => {
    const owned = await tx.$queryRaw<{id: string}[]>`SELECT d.id FROM "Document" d JOIN "Case" c ON d."caseId"=c.id
      WHERE d.id=${id} AND c.id=${caseId} AND d."organizationId"=${workspace.id} AND c."organizationId"=${workspace.id}
      AND d.status='ACTIVE' AND c.status='ACTIVE' AND c."clientPurgeAt" IS NULL FOR UPDATE OF d, c`;
    if (!owned.length) throw new HttpError("Document not found", 404);
    const select = { id: true, ...noteFields } as const;
    const stored = await tx.document.findUniqueOrThrow({ where: { id }, select });
    const review = noteReviewOf(stored);
    const disposition = statuses[input.action];
    const text = input.action === "ACCEPT" ? review.suggestion : input.action === "DECLINE" ? null : maskResidentNumbers(input.note?.trim() ?? "", workspace.tenantCode) || null;
    const result = (row: typeof stored) => ({ documentId: id, note: openDocumentNote(row.clientNote), noteBy: row.clientNoteBy, noteReview: noteReviewOf(row) });
    if (review.status === disposition && text === openDocumentNote(stored.clientNote) &&
      (input.revision === undefined || input.revision === review.revision || input.revision + 1 === review.revision)) return result(stored);
    if (input.revision !== undefined && input.revision !== review.revision) throw conflict();
    if (input.action !== "MANUAL" && (review.status !== "SUGGESTED" || !review.suggestion)) throw conflict();
    const row = await tx.document.update({ where: { id }, select, data: {
      clientNote: text ? sealDocumentNote(text) : null, clientNoteBy: "CLIENT", noteDisposition: disposition,
      noteSuggestion: stored.noteSuggestion ?? (review.suggestion ? sealDocumentNote(review.suggestion) : null),
      noteSuggestionDecision: input.action === "MANUAL" ? (stored.noteSuggestionDecision ?? (review.status === "SUGGESTED" ? "DECLINED" : null)) : disposition,
      noteRevision: { increment: 1 },
    } });
    return result(row);
  });
}