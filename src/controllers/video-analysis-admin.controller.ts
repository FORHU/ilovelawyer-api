import { Request, Response } from "express";
import Joi from "joi";
import { VideoAnalysisStatus } from "@prisma/client";
import VideoAnalysisSvc from "../services/video-analysis.service";
import VideoAnalysisRepo from "../repositories/video-analysis.repository";
import HttpError from "../utils/http-error";
import { getAdminTenant } from "../context/admin-tenant";
import SecurityAuditSvc from "../services/security-audit.service";

const listSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(25),
  status: Joi.string().valid(...Object.values(VideoAnalysisStatus)).optional(),
});

export default class VideoAnalysisAdminCtrl {
  /** GET /api/admin/video-analysis/jobs — video analysis jobs, newest first, with each video's
   * up-front estimate beside what its gpt-6.3-astra calls have cost so far (retries included). */
  static async list(req: Request, res: Response) {
    const { error, value } = listSchema.validate(req.query ?? {});
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await VideoAnalysisSvc.listForAdmin(value.page, value.limit, value.status));
  }

  /** POST /api/admin/video-analysis/jobs/:id/redrive — puts a dead-lettered job back on the queue
   * once its cause is fixed. It resumes from its first unfinished segment. */
  static async redrive(req: Request, res: Response) {
    const job = await VideoAnalysisRepo.findById(req.params.id);
    // A job in another tenant reads as not found to a tenant-scoped admin.
    const visible = job && (await VideoAnalysisRepo.listForAdminIds([job.id])).length === 1;
    if (!job || !visible) throw new HttpError("Video analysis job not found", 404);
    if (job.status !== VideoAnalysisStatus.DEAD_LETTER) throw new HttpError("Only a job in the dead-letter queue can be re-driven", 409);
    const updated = await VideoAnalysisSvc.redrive(job.id);
    await SecurityAuditSvc.record({
      action: "admin.video_analysis.redriven", actorId: req.user.userId, organizationId: null,
      targetType: "document", targetId: job.documentId, payload: { jobId: job.id, tenant: getAdminTenant()?.code ?? null },
    });
    return res.status(200).json(updated);
  }
}
