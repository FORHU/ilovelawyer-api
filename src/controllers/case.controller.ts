import { workspaceOf, type WorkspaceScope } from "../utils/workspace";
import { Request, Response } from "express";
import { ClientSide, VideoAnalysisStatus } from "@prisma/client";
import CaseSvc from "../services/case.service";
import DocumentChunkSvc from "../services/document-chunk.service";
import HttpError from "../utils/http-error";
import CaseAccess from "../utils/case-access";
import prisma from "../lib/prisma";
import VideoAnalysisSvc from "../services/video-analysis.service";
import VideoAnalysisRepo from "../repositories/video-analysis.repository";
import SecurityAuditSvc from "../services/security-audit.service";
import { PartyInput } from "../repositories/case.repository";
import { IncomingCaseDocument } from "../types/case.types";
import { normalizeCaseBody } from "../utils/case.utils";
import { defaultCaseLanguage } from "../utils/case-analysis-language";
import {
  createCaseSchema,
  listCasesSchema,
  updateCaseSchema,
  createCaseWithDocumentSchema,
  relevantChunksSchema,
  bulkCaseIdsSchema,
} from "../validation/case.validation";

export default class CaseCtrl {
  static async create(req: Request, res: Response) {
    const { error, value } = createCaseSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);

    const language = defaultCaseLanguage(workspaceOf(req).tenantCode);
    const result = await CaseSvc.create(workspaceOf(req), req.user.userId, workspaceOf(req).role, {
      ...(normalizeCaseBody(value) as {
        caseName: string;
        actionType?: string;
        jurisdiction?: string;
        ukJurisdiction?: string;
        clientSide?: ClientSide | null;
        notes?: string;
        parties?: PartyInput[];
        confidential?: boolean;
      }),
      ...(language ? { language } : {}),
    });
    return res.status(201).json(result);
  }

  static async list(req: Request, res: Response) {
    const { error, value } = listCasesSchema.validate(req.query, { convert: true });
    if (error) throw new HttpError(error.message, 400);

    const result = await CaseSvc.list(
      workspaceOf(req),
      req.user.userId,
      value.page,
      value.limit,
      value.search,
      value.status,
      value.createdBy,
      value.sort,
      value.order,
    );
    return res.status(200).json(result);
  }

  /** POST /api/my-cases/:id/opened — the app calls this when a user opens a case (Workspace,
   * Terminal or detail page). Explicit POST rather than stamping inside GET /:id, so plain reads
   * (which the app also does in the background) stay side-effect free. */
  static async markOpened(req: Request, res: Response) {
    await CaseSvc.markOpened(req.params.id, workspaceOf(req), req.user.userId);
    return res.status(204).send();
  }

  static async getById(req: Request, res: Response) {
    const result = await CaseSvc.getDetail(req.params.id, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  static async update(req: Request, res: Response) {
    const { error, value } = updateCaseSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);

    const result = await CaseSvc.update(req.params.id, workspaceOf(req), req.user.userId, normalizeCaseBody(value));
    return res.status(200).json(result);
  }

  static async delete(req: Request, res: Response) {
    await CaseSvc.delete(req.params.id, workspaceOf(req), req.user.userId);
    return res.status(204).send();
  }

  static async archive(req: Request, res: Response) {
    const result = await CaseSvc.archive(req.params.id, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  static async unarchive(req: Request, res: Response) {
    const result = await CaseSvc.unarchive(req.params.id, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  /** Bulk "Select All" archive — POST /api/my-cases/archive, not /:id/archive, so it can't
   * collide with the single-case route above (different segment count). */
  static async archiveMany(req: Request, res: Response) {
    const { error, value } = bulkCaseIdsSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);

    const result = await CaseSvc.archiveMany(value.ids, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  /** Bulk "Select All" restore — POST /api/my-cases/unarchive, not /:id/unarchive, so it can't
   * collide with the single-case route above (different segment count). */
  static async unarchiveMany(req: Request, res: Response) {
    const { error, value } = bulkCaseIdsSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);

    const result = await CaseSvc.unarchiveMany(value.ids, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  /** Bulk delete from the case list — DELETE /api/my-cases with an {ids} body, not /:id, so it
   * can't collide with the single-case route above (different segment count). */
  static async deleteMany(req: Request, res: Response) {
    const { error, value } = bulkCaseIdsSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);

    const result = await CaseSvc.deleteMany(value.ids, workspaceOf(req), req.user.userId);
    return res.status(200).json(result);
  }

  /** GET /cases/:caseId/documents/:documentId/video-analysis: the case first (404 if it isn't
   * visible to the user), then the document on it. */
  static async videoAnalysisStatus(req: Request, res: Response) {
    const { caseId, documentId } = req.params;
    await CaseAccess.loadAccessibleCase(caseId, req.user.userId);
    const doc = await prisma.document.findFirst({ where: { id: documentId, caseId }, select: { id: true } });
    if (!doc) throw new HttpError("Document not found", 404);
    return res.status(200).json(await VideoAnalysisSvc.statusForDocument(doc.id));
  }

  /** POST /api/cases/:caseId/documents/:documentId/video-analysis/retry — the lawyer app's "Try
   * again" on a failed video analysis. Puts the job back on the queue the way the admin re-drive
   * does: it resumes from its first unfinished part, and a part whose cut failed is cut again.
   * Only a failed job (DEAD_LETTER) can be retried, so one press starts one run. Anyone who could
   * upload to the case may press it. */
  static async retryVideoAnalysis(req: Request, res: Response) {
    const { caseId, documentId } = req.params;
    await CaseAccess.assertCanContribute(caseId, req.user.userId);
    const doc = await prisma.document.findFirst({ where: { id: documentId, caseId }, select: { id: true } });
    if (!doc) throw new HttpError("Document not found", 404);
    const job = await VideoAnalysisRepo.findByDocument(doc.id);
    if (!job) throw new HttpError("This document has no video analysis", 404);
    if (job.status !== VideoAnalysisStatus.DEAD_LETTER) throw new HttpError("Only a failed video analysis can be tried again", 409);
    await VideoAnalysisSvc.redrive(job.id);
    await SecurityAuditSvc.record({
      action: "case.video_analysis.retried", actorId: req.user.userId, organizationId: null,
      targetType: "document", targetId: doc.id, payload: { jobId: job.id, caseId },
    });
    return res.status(200).json(await VideoAnalysisSvc.statusForDocument(doc.id));
  }

  static async handleCreateCaseWithDocument(req: Request, res: Response) {
    const input = {
      ...req.body,
      ...(req.params.caseId ? { caseId: String(req.params.caseId) } : {}),
    };

    const { error, value } = createCaseWithDocumentSchema.validate(input);
    if (error) throw new HttpError(error.message, 400);

    const caseData: { caseId: string; scope: WorkspaceScope; userId: string } = {
      caseId: value.caseId,
      scope: workspaceOf(req),
      userId: req.user.userId,
    };

    const documentData: IncomingCaseDocument[] = value.documentData.map((doc: any) => ({
      filename: doc.filename,
      s3Key: doc.s3Key,
      metaData: doc.metaData,
    }));


    const result = await CaseSvc.handleCreateCaseWithDocument(caseData, documentData);
    return res.status(201).json(result);
  }

  /** Rank READY case-document chunks for a query — payload for chat-wonder case grounding. */
  static async relevantChunks(req: Request, res: Response) {
    const { error, value } = relevantChunksSchema.validate(req.body, { convert: true });
    if (error) throw new HttpError(error.message, 400);

    // Throws 404 if the case is missing, not in this organization, or one this user can't open.
    await CaseSvc.getById(req.params.caseId, workspaceOf(req), req.user.userId);

    const result = await DocumentChunkSvc.relevantChunksForCase(
      req.params.caseId,
      value.query,
      value.limit,
    );
    return res.status(200).json(result);
  }
}
