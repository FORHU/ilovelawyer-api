import { createHash } from "crypto";
import type { IntakeSource } from "../types/client-intake";

/** The note the client wrote on the case form ("What happened", "What you want"), kept in Case.notes.
 * It is the client's own account, given before anything they say in the Interview. */

/** How the reader cites the note, next to M1 (messages) and P1 (document passages). */
export const FORM_NOTE_HANDLE = "F1";

/** Stands in for a message id where a saved correction names the earlier account it replaces. */
export const FORM_NOTE_ID = "00000000-0000-0000-0000-000000000000";

/** The note without the form's own headings, which are never the client's words. */
export function formNoteText(notes: string | null | undefined): string {
  return (notes ?? "").replace(/^(?:What happened|What I want):[ \t]*/gmu, "").trim();
}

/** Which wording of the note was read, so what it said before an edit is never shown as current. */
export function formNoteRevision(notes: string | null | undefined): string | null {
  const text = formNoteText(notes);
  return text ? createHash("sha256").update(text).digest("hex").slice(0, 20) : null;
}

export function formNoteSource(notes: string | null | undefined): IntakeSource | null {
  const noteRevision = formNoteRevision(notes);
  return noteRevision ? { kind: "CASE_DETAILS", messageId: null, documentId: null, documentName: null, page: null, noteRevision } : null;
}

/** Cites the note, not a person or detail filled in elsewhere on the form (also CASE_DETAILS). */
export function isFormNote(source: IntakeSource): boolean {
  return source.kind === "CASE_DETAILS" && !!source.noteRevision;
}

/** Cites a person as entered in the form's own field for the other people involved. */
export function isFormParty(source: IntakeSource): boolean {
  return source.kind === "CASE_DETAILS" && !source.noteRevision;
}

/** Both parts of the form read as "You entered", so a person entered in both shows it once. */
export function withOneFormSource<T extends { sources: IntakeSource[] }>(people: T[]): T[] {
  return people.map(p => p.sources.some(isFormParty) && p.sources.some(isFormNote) ? { ...p, sources: p.sources.filter(s => !isFormNote(s)) } : p);
}

/** The client said it themselves, in the Interview or on the form. */
export function isClientAccount(source: IntakeSource): boolean {
  return source.kind === "CLIENT" || isFormNote(source);
}

/** The message a client's statement came from, or FORM_NOTE_ID for the form note. */
export function accountId(source: IntakeSource): string | null {
  return isFormNote(source) ? FORM_NOTE_ID : source.kind === "CLIENT" ? source.messageId : null;
}
