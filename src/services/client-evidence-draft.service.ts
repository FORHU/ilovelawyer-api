import { dateSuggestionFields, suggestEvidenceDate, type EvidenceDate } from "./evidence-date.service";
import { randomUUID } from "crypto";
import prisma from "../lib/prisma";
import { openDocumentNote, sealDocumentNote } from "../repositories/document-note.repository";
import HttpError from "../utils/http-error";
import { getObjectHead, getProxyFileUrl } from "../utils/s3";
import { firmScope } from "../utils/workspace";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import SecurityAuditSvc from "./security-audit.service";
import DocumentSvc, { type EvidenceDraftFields } from "./document.service";
import { openEvidenceQuestion, sealEvidenceQuestion, suggestEvidenceQuestion } from "./evidence-question.service";
import { questionFields } from "../utils/evidence-question-plan";

type Source = EvidenceDraftFields["evidenceSource"];
type FileMetadata = { filename: string; contentType: string; fileSize: number };
const unavailable = () => new HttpError("Pending evidence not found", 404);

type GrantRow = { evidenceDraftId: string | null; filename: string; evidenceSource: string | null; evidenceSuggestionId: string | null;
  pendingDateSuggestion: string | null; pendingClientNote: string | null; pendingQuestion: string | null };
/** A waiting file as the evidence step shows it: its dates, note, and the AI's question (B4). */
function view(g: GrantRow) {
  return { ...dateSuggestionFields(g.pendingDateSuggestion), ...questionFields(openEvidenceQuestion(g.pendingQuestion)), id: g.evidenceDraftId!,
    name: g.filename, source: g.evidenceSource, suggestionId: g.evidenceSuggestionId, note: openDocumentNote(g.pendingClientNote) };
}

export default class ClientEvidenceDraftSvc {
  static async start(workspace: ClientWorkspace, userId: string, caseId: string, file: FileMetadata, source: Source, suggestionId?: string) {
    await ClientCaseSvc.load(workspace, caseId);
    if (suggestionId && !await prisma.caseMissingEvidence.findFirst({ where: { id: suggestionId, caseId }, select: { id: true } })) throw unavailable();
    const id = randomUUID();
    const upload = await DocumentSvc.presign(firmScope(workspace.id), userId, file.filename, file.contentType, caseId, undefined, file.fileSize,
      { evidenceDraftId: id, evidenceSource: source, evidenceSuggestionId: suggestionId });
    return { ...upload, id };
  }

  static async uploaded(workspace: ClientWorkspace, userId: string, caseId: string, id: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const where = { userId, caseId, evidenceDraftId: id, cancelledAt: null, expiresAt: { gt: new Date() } };
    const grant = await prisma.documentUploadGrant.findFirst({ where });
    if (!grant) {
      // Another tab may already have confirmed the grant whose acknowledgement was interrupted.
      const saved = await prisma.document.findFirst({ where: { userId, caseId, evidenceDraftId: id },
        select: { name: true, evidenceSource: true, evidenceSuggestionId: true, clientNote: true, evidenceQuestion: true } });
      if (saved) return { ...dateSuggestionFields(null), ...questionFields(openEvidenceQuestion(saved.evidenceQuestion)), id, name: saved.name,
        source: saved.evidenceSource, suggestionId: saved.evidenceSuggestionId, note: openDocumentNote(saved.clientNote) };
      throw new HttpError("Pending evidence not found", 404, "EVIDENCE_DRAFT_UNAVAILABLE");
    }
    await getObjectHead(grant.key, 1);
    // The PUT link expires after an hour. Give a reviewed upload a day for the Done action.
    if (!(await prisma.documentUploadGrant.updateMany({ where, data: { uploadedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) } })).count) throw unavailable();
    void suggestEvidenceDate(workspace,userId,caseId,grant);
    void suggestEvidenceQuestion(workspace, userId, caseId, grant);
    return view(grant);
  }

  static async list(workspace: ClientWorkspace, userId: string, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const rows = await prisma.documentUploadGrant.findMany({ where: { userId, caseId, evidenceDraftId: { not: null },
      uploadedAt: { not: null }, cancelledAt: null, expiresAt: { gt: new Date() } }, orderBy: [{ uploadedAt: "asc" }, { key: "asc" }] });
    return rows.map(view);
  }

  /** The client's tap answer to the question about a waiting file (one of the answers it offered),
   * or null to take it back. 404 when the file is gone or has no question (yet). */
  static async answer(workspace: ClientWorkspace, userId: string, caseId: string, id: string, answer: string | null) {
    await ClientCaseSvc.load(workspace, caseId);
    const where = { userId, caseId, evidenceDraftId: id, cancelledAt: null, uploadedAt: { not: null }, expiresAt: { gt: new Date() } };
    const grant = await prisma.documentUploadGrant.findFirst({ where, select: { pendingQuestion: true } });
    const question = openEvidenceQuestion(grant?.pendingQuestion);
    if (!grant || !question) throw new HttpError("This file has no question to answer", 404, "EVIDENCE_QUESTION_UNAVAILABLE");
    if (answer !== null && !question.answers.includes(answer)) throw new HttpError("Pick one of the answers offered", 400, "EVIDENCE_ANSWER_INVALID");
    // Only over the question just read: the AI never writes a second one, so this guards a removed file.
    const updated = await prisma.documentUploadGrant.updateMany({ where: { ...where, pendingQuestion: grant.pendingQuestion },
      data: { pendingQuestion: sealEvidenceQuestion({ ...question, answer }) } });
    if (!updated.count) throw unavailable();
    return questionFields({ ...question, answer });
  }

  static async url(workspace: ClientWorkspace, userId: string, caseId: string, id: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const grant = await prisma.documentUploadGrant.findFirst({ where: { userId, caseId, evidenceDraftId: id,
      uploadedAt: { not: null }, cancelledAt: null, expiresAt: { gt: new Date() } }, select: { key: true, filename: true } });
    if (!grant) throw unavailable();
    return { url: getProxyFileUrl(grant.key, { filename: grant.filename, disposition: "attachment", expiresIn: 300,
      orgId: workspace.id, audit: { kind: "evidence_draft", caseId, id } }) };
  }

  static async setNote(workspace: ClientWorkspace, userId: string, caseId: string, id: string, note: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const updated = await prisma.documentUploadGrant.updateMany({
      where: { userId, caseId, evidenceDraftId: id, cancelledAt: null, uploadedAt: { not: null }, expiresAt: { gt: new Date() } },
      data: { pendingClientNote: sealDocumentNote(note) },
    });
    if (!updated.count) throw unavailable();
  }

  static async remove(workspace: ClientWorkspace, userId: string, caseId: string, id: string) {
    await ClientCaseSvc.load(workspace, caseId);
    // Retain the key for cleanup after the original PUT link can no longer recreate it.
    await prisma.documentUploadGrant.updateMany({ where: { userId, caseId, evidenceDraftId: id, cancelledAt: null }, data: { cancelledAt: new Date() } });
  }

  static async confirm(workspace: ClientWorkspace, userId: string, caseId: string, id: string, events: EvidenceDate[] = []) {
    await ClientCaseSvc.load(workspace, caseId);
    const owner = { userId, caseId, evidenceDraftId: id };
    const receipt = () => prisma.document.findFirst({ where: owner, select: { id: true } });
    const previouslyAdded = await receipt();
    if (previouslyAdded) return previouslyAdded;
    const grant = await prisma.documentUploadGrant.findFirst({ where: { ...owner, cancelledAt: null, uploadedAt: { not: null }, expiresAt: { gt: new Date() } } });
    if (!grant) throw unavailable();
    try {
      const doc = await ClientCaseSvc.addDocument(workspace, userId, caseId,
        { key: grant.key, name: grant.filename, contentType: grant.contentType, fileSize: grant.fileSize },
        { timelineEvents: events, evidenceDraftId: id, evidenceSource: grant.evidenceSource === "GMAIL" ? "GMAIL" : "FILE", evidenceSuggestionId: grant.evidenceSuggestionId ?? undefined });
      if (grant.evidenceSource === "GMAIL") await SecurityAuditSvc.record({ action: "gmail.imported_to_case", actorId: userId,
        targetType: "case", targetId: caseId, payload: { documentIds: [doc.id], draftId: id } });
      return { id: doc.id };
    } catch (err) {
      const concurrent = await receipt();
      if (concurrent) return concurrent;
      throw err;
    }
  }
}
