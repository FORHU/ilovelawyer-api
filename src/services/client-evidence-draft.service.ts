import { openSuggestion, suggestEvidenceDate, type EvidenceDate } from "./evidence-date.service";
import { randomUUID } from "crypto";
import prisma from "../lib/prisma";
import { openDocumentNote, sealDocumentNote } from "../repositories/document-note.repository";
import HttpError from "../utils/http-error";
import { getObjectHead, getProxyFileUrl } from "../utils/s3";
import { assertBatchWithinLimit } from "../utils/upload-batch-limit";
import { firmScope } from "../utils/workspace";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import SecurityAuditSvc from "./security-audit.service";
import DocumentSvc, { type EvidenceDraftFields } from "./document.service";

type Source = EvidenceDraftFields["evidenceSource"];
type FileMetadata = { filename: string; contentType: string; fileSize: number };
const unavailable = () => new HttpError("Pending evidence not found", 404);

export default class ClientEvidenceDraftSvc {
  static async start(workspace: ClientWorkspace, userId: string, caseId: string, file: FileMetadata, source: Source, suggestionId?: string) {
    await ClientCaseSvc.load(workspace, caseId);
    if (suggestionId && !await prisma.caseMissingEvidence.findFirst({ where: { id: suggestionId, caseId }, select: { id: true } })) throw unavailable();
    assertBatchWithinLimit([file.fileSize]);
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
        select: { name: true, evidenceSource: true, evidenceSuggestionId: true, clientNote: true } });
      if (saved) return { dateSuggestion:null, id, name: saved.name, source: saved.evidenceSource, suggestionId: saved.evidenceSuggestionId, note: openDocumentNote(saved.clientNote) };
      throw new HttpError("Pending evidence not found", 404, "EVIDENCE_DRAFT_UNAVAILABLE");
    }
    await getObjectHead(grant.key, 1);
    // The PUT link expires after an hour. Give a reviewed upload a day for the Done action.
    if (!(await prisma.documentUploadGrant.updateMany({ where, data: { uploadedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000) } })).count) throw unavailable();
    void suggestEvidenceDate(workspace,userId,caseId,grant);
    return { dateSuggestion:openSuggestion(grant.pendingDateSuggestion), id, name: grant.filename, source: grant.evidenceSource, suggestionId: grant.evidenceSuggestionId, note: openDocumentNote(grant.pendingClientNote) };
  }

  static async list(workspace: ClientWorkspace, userId: string, caseId: string) {
    await ClientCaseSvc.load(workspace, caseId);
    const rows = await prisma.documentUploadGrant.findMany({ where: { userId, caseId, evidenceDraftId: { not: null },
      uploadedAt: { not: null }, cancelledAt: null, expiresAt: { gt: new Date() } }, orderBy: [{ uploadedAt: "asc" }, { key: "asc" }] });
    return rows.map(g => ({ dateSuggestion:openSuggestion(g.pendingDateSuggestion), id: g.evidenceDraftId!, name: g.filename, source: g.evidenceSource, suggestionId: g.evidenceSuggestionId, note: openDocumentNote(g.pendingClientNote) }));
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

  static async confirm(workspace: ClientWorkspace, userId: string, caseId: string, id: string, event?: EvidenceDate) {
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
        { timelineEvent:event, evidenceDraftId: id, evidenceSource: grant.evidenceSource === "GMAIL" ? "GMAIL" : "FILE", evidenceSuggestionId: grant.evidenceSuggestionId ?? undefined });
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
