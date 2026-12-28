import { MissingEvidenceSeverity, MissingEvidenceStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { AI_MISSING_EVIDENCE_NOTE, CLIENT_INTAKE_EVIDENCE_NOTE } from "../constants/missing-evidence.constants";
import { withClientProof, type ProofGap } from "../utils/client-proof-matching";
import { confirmedDocumentNote } from "./document-note.repository";

async function includeCaseDocuments<T extends ProofGap>(rows: T[]): Promise<T[]> {
  const caseIds = [...new Set(rows.filter(r => r.notes === CLIENT_INTAKE_EVIDENCE_NOTE).map(r => r.caseId))];
  if (!caseIds.length) return rows;
  const documents = await prisma.document.findMany({
    where: { caseId: { in: caseIds }, status: "ACTIVE" },
    select: { id: true, caseId: true, name: true, evidenceSuggestionId: true, createdAt: true,
      documentType: true, clientNote: true, clientNoteBy: true, noteDisposition: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return withClientProof(rows, documents.map(d => ({ ...d, confirmedNote: confirmedDocumentNote(d)?.note ?? null })));
}

/** One proof suggested to the client from their story, as createClientIntakeOnce stores it. */
export interface ClientIntakeEvidenceRow {
  label: string;
  detail: string | null;
  /** How it's best added: "photos", "files", "email" or "memo". */
  suggestedSource: string;
}

/** A stable 32-bit key for an advisory lock on one case's suggestions (as intake-chat.repository's). */
function lockKeyFor(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0;
  return hash;
}

/** One AI-generated gap as replaceAiItems stores it. */
export interface AiMissingEvidenceRow {
  label: string;
  detail: string | null;
  suggestedSource: string | null;
  claimId: string | null;
  severity: MissingEvidenceSeverity;
}

export default class MissingEvidenceRepo {
  static async find(id: string, caseId: string) {
    return prisma.caseMissingEvidence.findFirst({ where: { id, caseId } });
  }

  /** Open gaps first, then the most severe, so the panel leads with what still needs work. */
  /** Each case's most useful proof still to add: open, not filled by an upload and not one the
   * client said they don't have; most severe first, then newest (as list orders them). Keyed by
   * case id; a case with none is left out. */
  static async topOpenForClient(caseIds: string[]): Promise<Map<string, {id:string;label:string}>> {
    if (!caseIds.length) return new Map();
    const rows = await includeCaseDocuments(await prisma.caseMissingEvidence.findMany({
      where: { caseId: { in: caseIds }, OR: [
        { status: "OPEN", clientDismissedAt: null },
        { notes: CLIENT_INTAKE_EVIDENCE_NOTE },
        { filledByDocumentId: { not: null } },
      ] },
      select: { id: true, caseId: true, label: true, severity: true, createdAt: true, status: true, notes: true,
        clientDismissedAt: true, filledByDocumentId: true, filledAt: true, filledViaIntake: true },
    }));
    const bySeverity = { CRITICAL: 0, MODERATE: 1, MINOR: 2 } as const;
    rows.sort((a, b) => bySeverity[a.severity] - bySeverity[b.severity] || b.createdAt.getTime() - a.createdAt.getTime());
    const top = new Map<string, {id:string;label:string}>();
    for (const row of rows) {
      if (row.status === "OPEN" && !row.filledByDocumentId && !row.clientDismissedAt && !top.has(row.caseId)) {
        top.set(row.caseId, { id: row.id, label: row.label });
      }
    }
    return top;
  }

  static async list(caseId: string) {
    const rows = await includeCaseDocuments(await prisma.caseMissingEvidence.findMany({ where: { caseId } }));
    const byStatus = { OPEN: 0, RESOLVED: 1, DISMISSED: 2 } as const;
    const bySeverity = { CRITICAL: 0, MODERATE: 1, MINOR: 2 } as const;
    return rows.sort(
      (a, b) =>
        byStatus[a.status] - byStatus[b.status] ||
        bySeverity[a.severity] - bySeverity[b.severity] ||
        b.createdAt.getTime() - a.createdAt.getTime(),
    );
  }

  /**
   * #159: tags a gap as filled by an intake-time evidence upload. CW decides which gap the
   * uploaded evidence resolved (from its structured extraction) and passes that gap's id back
   * through ilovelawyer-api; this just records the link once the document's extraction has gone
   * READY. Deliberately does not touch `status` — that stays the lawyer's own call via
   * updateStatus below, so an intake fill surfaces as "evidence attached" without silently
   * marking the gap RESOLVED on the client's say-so alone.
   */
  /** The proofs suggested to the client from their story (CLIENT_INTAKE_EVIDENCE_NOTE), in the
   * order they were suggested. */
  static async listClientIntake(caseId: string) {
    // Reserve older explicit upload links even when they point to a different kind of gap.
    const rows = await prisma.caseMissingEvidence.findMany({
      where: { caseId, OR: [{ notes: CLIENT_INTAKE_EVIDENCE_NOTE }, { filledByDocumentId: { not: null } }] },
      orderBy: { createdAt: "asc" },
    });
    return (await includeCaseDocuments(rows)).filter(r => r.notes === CLIENT_INTAKE_EVIDENCE_NOTE);
  }

  /** Saves a case's suggestions unless it already has some: of two starts at once, the first set is
   * kept (an advisory lock on the case makes check-then-insert atomic). Returns the case's
   * suggestions either way. Each is stamped a millisecond apart so they keep their order. */
  static async createClientIntakeOnce(caseId: string, rows: ClientIntakeEvidenceRow[]) {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockKeyFor(`client-evidence:${caseId}`)})`;
      if (await tx.caseMissingEvidence.count({ where: { caseId, notes: CLIENT_INTAKE_EVIDENCE_NOTE } })) return;
      const now = Date.now();
      await tx.caseMissingEvidence.createMany({
        data: rows.map((row, i) => ({
          caseId,
          label: row.label,
          detail: row.detail,
          suggestedSource: row.suggestedSource,
          severity: MissingEvidenceSeverity.MODERATE,
          notes: CLIENT_INTAKE_EVIDENCE_NOTE,
          createdAt: new Date(now + i),
        })),
      });
    });
    return MissingEvidenceRepo.listClientIntake(caseId);
  }

  /** "I don't have this" on one of the client's suggestions, or undoing it (`at` null). False when the
   * id isn't one of this case's client suggestions. */
  static async setClientDismissed(id: string, caseId: string, at: Date | null): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.caseMissingEvidence.updateMany({ where: { id, caseId, notes: CLIENT_INTAKE_EVIDENCE_NOTE }, data: { clientDismissedAt: at } });
      // Their word over a file only the AI matched, which may have come while they were answering.
      if (count && at) await tx.caseMissingEvidence.updateMany({ where: { id, filledViaIntake: false }, data: { filledByDocumentId: null, filledAt: null } });
      return count === 1;
    });
  }

  /** A document the client removed no longer fills anything: the gaps it filled are open again (an
   * intake fill only; the lawyer's own triage, `status`, is left alone). */
  static async clearFilledByDocument(caseId: string, documentId: string) {
    const affected = await prisma.caseMissingEvidence.findMany({ where: { caseId, filledByDocumentId: documentId }, select: { id: true } });
    for (const gap of affected) {
      const next = await prisma.document.findFirst({ where: { caseId, evidenceSuggestionId: gap.id, id: { not: documentId }, status: "ACTIVE" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { id: true, createdAt: true } });
      await prisma.caseMissingEvidence.updateMany({ where: { id: gap.id, caseId, filledByDocumentId: documentId },
        data: { filledByDocumentId: next?.id ?? null, filledAt: next?.createdAt ?? null, filledViaIntake: !!next } });
    }
  }

  static async markFilledByDocument(id: string, caseId: string, documentId: string) {
    const existing = await prisma.caseMissingEvidence.findFirst({ where: { id, caseId } });
    if (!existing) return null;
    return prisma.caseMissingEvidence.update({
      where: { id },
      data: { filledByDocumentId: documentId, filledAt: new Date(), filledViaIntake: true },
    });
  }

  /** Fills one of the client's suggestions with a document the AI recognised as that proof. Only a
   * suggestion still open (not filled, nor one they said they don't have) and a document still on
   * the case that fills nothing else: the client's own choices always win. filledViaIntake
   * stays false, which marks the match as the AI's: a file the client chooses for the suggestion, or
   * "I don't have this", replaces it. False when not filled. */
  static async fillClientIntake(id: string, caseId: string, documentId: string): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      // Held to the end, so removing the document waits and then reopens the suggestion.
      const [doc] = await tx.$queryRaw<{ evidenceSuggestionId: string | null }[]>`SELECT "evidenceSuggestionId" FROM "Document"
        WHERE id = ${documentId} AND "caseId" = ${caseId} AND status = 'ACTIVE' FOR UPDATE`;
      if (!doc || doc.evidenceSuggestionId) return false;
      if (await tx.caseMissingEvidence.count({ where: { caseId, filledByDocumentId: documentId } })) return false;
      const gap = await tx.caseMissingEvidence.findFirst({ where: { id, caseId, notes: CLIENT_INTAKE_EVIDENCE_NOTE }, select: { filledByDocumentId: true } });
      if (!gap) return false;
      // A link left by a document no longer on the case fills nothing.
      if (gap.filledByDocumentId && await tx.document.count({ where: { id: gap.filledByDocumentId, caseId, status: "ACTIVE" } })) return false;
      const { count } = await tx.caseMissingEvidence.updateMany({
        where: { id, status: "OPEN", clientDismissedAt: null, filledByDocumentId: gap.filledByDocumentId },
        data: { filledByDocumentId: documentId, filledAt: new Date(), filledViaIntake: false },
      });
      return count === 1;
    });
  }

  /** The lawyer's triage. Mirrors EvidenceRepo.updateContradictionStatus: reopening clears the
   * resolution, so a row never shows a stale note beside an OPEN status. */
  static async updateStatus(
    id: string,
    caseId: string,
    data: { status: MissingEvidenceStatus; resolutionNote: string | null; resolvedById: string | null },
  ) {
    const existing = await prisma.caseMissingEvidence.findFirst({ where: { id, caseId } });
    if (!existing) return null;
    const open = data.status === "OPEN";
    return prisma.caseMissingEvidence.update({
      where: { id },
      data: {
        status: data.status,
        resolutionNote: open ? null : data.resolutionNote,
        resolvedAt: open ? null : new Date(),
        resolvedById: open ? null : data.resolvedById,
      },
    });
  }

  /**
   * Replaces every AI-authored row with a fresh batch — mirrors CaseFindingRepo.replaceAiFindings.
   * Manually-created rows are untouched, and so are AI rows a lawyer has edited (lawyerEditedAt);
   * an incoming row repeating one of those is dropped rather than duplicated. A row a lawyer has
   * already triaged is replaced like any other: carrying triage across regenerations needs the
   * gap to be identified across runs, which is the change tracked in issue #315.
   */
  static async replaceAiItems(caseId: string, items: AiMissingEvidenceRow[]) {
    await prisma.$transaction(async (tx) => {
      const kept = await tx.caseMissingEvidence.findMany({
        where: { caseId, notes: AI_MISSING_EVIDENCE_NOTE, lawyerEditedAt: { not: null } },
        select: { label: true },
      });
      const keptLabels = new Set(kept.map((row) => row.label.trim().toLowerCase()));
      await tx.caseMissingEvidence.deleteMany({
        where: { caseId, notes: AI_MISSING_EVIDENCE_NOTE, lawyerEditedAt: null },
      });
      const fresh = items.filter((item) => !keptLabels.has(item.label.trim().toLowerCase()));
      if (fresh.length === 0) return;
      await tx.caseMissingEvidence.createMany({
        data: fresh.map((item) => ({ ...item, caseId, notes: AI_MISSING_EVIDENCE_NOTE })),
      });
    });
    return this.list(caseId);
  }
}
