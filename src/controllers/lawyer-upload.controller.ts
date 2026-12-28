import { Request, Response } from "express";
import UploadSvc from "../services/upload.service";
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
    const items = await UploadSvc.presign(workspaceOf(req), req.user.userId, value.files, value.caseId, value.consultationId);
    return res.status(200).json({ items });
  }

  /** POST /api/lawyer/uploads/confirm — `{ documents, failed: [{ key, name, error }] }`. Each file
   * is checked on its own (#888): 201 when at least one document was made, 200 when every file
   * was refused (documents is then empty). A batch-wide problem (access, grants, storage) is
   * still an error response for the whole request. */
  static async confirm(req: Request, res: Response) {
    const { error, value } = lawyerConfirmSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    const result = await UploadSvc.confirmEach(workspaceOf(req), req.user.userId, value.items, value.caseId, value.consultationId);
    return res.status(result.documents.length ? 201 : 200).json(result);
  }

  /** POST /api/lawyer/uploads/multipart/complete — a large file's parts are all in S3. */
  static async completeMultipart(req: Request, res: Response) {
    const { error, value } = lawyerCompleteMultipartSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    await UploadSvc.completeMultipart(req.user.userId, value.key, value.uploadId, value.parts);
    return res.status(204).send();
  }

  /** POST /api/lawyer/uploads/cancel — releases reserved space for uploads stopped before confirm. */
  static async cancel(req: Request, res: Response) {
    const { error, value } = lawyerCancelSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await UploadSvc.cancel(req.user.userId, value.items));
  }
}
