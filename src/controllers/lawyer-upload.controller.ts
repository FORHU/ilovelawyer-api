import { Request, Response } from "express";
import LawyerUploadSvc from "../services/lawyer-upload.service";
import StorageQuotaSvc from "../services/storage-quota.service";
import HttpError from "../utils/http-error";
import { workspaceOf } from "../utils/workspace";
import {
  lawyerCancelSchema,
  lawyerCompleteMultipartSchema,
  lawyerConfirmSchema,
  lawyerPresignSchema,
} from "../validation/lawyer-upload.validation";

export default class LawyerUploadCtrl {
  /** POST /api/lawyer/uploads/presign */
  static async presign(req: Request, res: Response) {
    const { error, value } = lawyerPresignSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const items = await LawyerUploadSvc.presign(workspaceOf(req), req.user.userId, value.files, value.caseId, value.consultationId);
    return res.status(200).json({ items });
  }

  /** POST /api/lawyer/uploads/confirm */
  static async confirm(req: Request, res: Response) {
    const { error, value } = lawyerConfirmSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const docs = await LawyerUploadSvc.confirm(workspaceOf(req), req.user.userId, value.items, value.caseId, value.consultationId);
    return res.status(201).json(docs);
  }

  /** POST /api/lawyer/uploads/multipart/complete — a large file's parts are all in S3. */
  static async completeMultipart(req: Request, res: Response) {
    const { error, value } = lawyerCompleteMultipartSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    await LawyerUploadSvc.completeMultipart(req.user.userId, value.key, value.uploadId, value.parts);
    return res.status(204).send();
  }

  /** POST /api/lawyer/uploads/cancel — releases reserved space for uploads stopped before confirm. */
  static async cancel(req: Request, res: Response) {
    const { error, value } = lawyerCancelSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await LawyerUploadSvc.cancel(req.user.userId, value.items));
  }

  /** GET /api/storage/usage — the lawyer's own storage, with a breakdown by case. */
  static async usage(req: Request, res: Response) {
    return res.status(200).json(await StorageQuotaSvc.usageWithBreakdown(req.user.userId));
  }
}
