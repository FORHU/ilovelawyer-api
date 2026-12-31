import { type DocumentNoteAuthor, RagStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";

/** Bound into the sealed value, as IntakeMessage's labels are. */
export const DOCUMENT_CLIENT_NOTE = "Document.clientNote";

export const sealDocumentNote = (plain: string): string => sealIntakeField(plain, DOCUMENT_CLIENT_NOTE, true) as string;

/** A stored note, opened: null when there's none, or it's sealed and can't be opened (logged). */
export const openDocumentNote = (stored: string | null | undefined): string | null => (stored ? (openIntakeField(stored, DOCUMENT_CLIENT_NOTE) ?? null) : null);

export const noteFields = {
  clientNote: true, clientNoteBy: true, noteSuggestion: true, noteDisposition: true,
  noteSuggestionDecision: true, noteRevision: true,
} as const;

interface NoteRow {
  id: string;
  clientNote?: string | null;
  clientNoteBy?: DocumentNoteAuthor | null;
  noteDisposition?: string | null;
  noteSuggestion?: string | null;
  noteSuggestionDecision?: string | null;
  noteRevision?: number;
}
export function noteReviewOf(d: NoteRow) {
  const proposed = d.noteSuggestion ?? (d.clientNoteBy === "AI" ? d.clientNote : null);
  return { status: d.noteDisposition ?? (d.clientNoteBy === "CLIENT" ? "MANUAL" : proposed ? "SUGGESTED" : "NONE"),
    revision: d.noteRevision ?? 0, suggestion: openDocumentNote(proposed), sourceDocumentId: d.id,
    suggestionDecision: d.noteSuggestionDecision ?? null };
}
/** Never give a raw proposal to an intake prompt or an authorized lawyer as client context. */
export function confirmedDocumentNote(d?: NoteRow) {
  if (!d || d.noteDisposition === "DECLINED" || d.clientNoteBy !== "CLIENT") return null;
  const note = openDocumentNote(d.clientNote);
  if (!note) return null;
  const disposition = d.noteDisposition === "ACCEPTED" ? "ACCEPTED" : d.noteDisposition === "EDITED" ? "EDITED" : "MANUAL";
  return { note, noteBy: disposition === "ACCEPTED" ? "AI" as const : "CLIENT" as const, noteDisposition: disposition };
}

/** At most this many notes are drafted for one case in one go (a bulk upload waits for the next). */
export const DRAFT_BATCH = 10;

/** The client's notes on their documents (Document.clientNote): sealed on the way in, opened on the
 * way out. */
export default class DocumentNoteRepo {
  /** A case's read documents with no note yet, newest first: the ones the AI may draft one for. */
  static async listNeedingDraft(caseId: string) {
    return prisma.document.findMany({
      where: { caseId, status: "ACTIVE", ragStatus: RagStatus.READY, clientNoteBy: null, clientNote: null },
      select: { id: true, name: true, mimeType: true, category: true, evidenceSuggestionId: true },
      orderBy: { createdAt: "desc" },
      take: DRAFT_BATCH,
    });
  }

  /** Whether a document still has no note, asked once it's claimed for drafting. */
  static async needsDraft(id: string): Promise<boolean> {
    return (await prisma.document.count({ where: { id, status: "ACTIVE", clientNoteBy: null, clientNote: null } })) === 1;
  }

  /** Saves the AI's draft, unless the client wrote a note meanwhile (never overwritten). A null
   * draft (nothing useful to say) is saved as tried, so the document isn't sent to the AI again. */
  static async saveDraft(documentId: string, note: string | null): Promise<boolean> {
    const { count } = await prisma.document.updateMany({
      where: { id: documentId, clientNoteBy: null, clientNote: null, noteDisposition: null, status: "ACTIVE" },
      data: { clientNote: note ? sealDocumentNote(note) : null, clientNoteBy: "AI", noteRevision: { increment: 1 } },
    });
    return count === 1;
  }
  /** The existing UK/PH editor can replace or clear its document note. */
  static async saveClientNote(documentId: string, caseId: string, note: string): Promise<boolean> {
    const { count } = await prisma.document.updateMany({
      where: { id: documentId, caseId, status: "ACTIVE" },
      data: { clientNote: note ? sealDocumentNote(note) : null, clientNoteBy: "CLIENT" },
    });
    return count === 1;
  }

}
