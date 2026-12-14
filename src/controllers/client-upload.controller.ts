import { Request, Response } from "express";
import ClientUploadSvc from "../services/client-upload.service";
import type { CompletedPartInput } from "../services/upload.service";
import HttpError from "../utils/http-error";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import {
  lawyerCancelSchema,
  lawyerCompleteMultipartSchema,
  lawyerConfirmSchema,
  lawyerPresignSchema,
} from "../validation/lawyer-upload.validation";
import {
  clientCreateFolderSchema,
  clientCreateFolderTreeSchema,
  clientListFoldersSchema,
  clientMoveDocumentsSchema,
  clientUpdateFolderSchema,
} from "../validation/client-upload.validation";

function valid<T>(schema: { validate: (v: unknown, o?: object) => { error?: Error; value: T } }, input: unknown, convert = false): T {
  const { error, value } = schema.validate(input, convert ? { convert: true } : undefined);
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** /api/client/cases/:caseId/uploads and /folders — the client app's uploads and folders, the same
 * pipeline and folders as the lawyer app (ClientUploadSvc). */
export default class ClientUploadCtrl {
  static async presign(req: Request, res: Response) {
    const { files } = valid<{ files: Parameters<typeof ClientUploadSvc.presign>[3] }>(lawyerPresignSchema, req.body);
    res.status(200).json({ items: await ClientUploadSvc.presign(clientWorkspaceOf(req), req.user.userId, req.params.caseId, files) });
  }

  static async completeMultipart(req: Request, res: Response) {
    const v = valid<{ key: string; uploadId: string; parts: CompletedPartInput[] }>(lawyerCompleteMultipartSchema, req.body);
    await ClientUploadSvc.completeMultipart(clientWorkspaceOf(req), req.user.userId, req.params.caseId, v.key, v.uploadId, v.parts);
    res.status(204).send();
  }

  static async cancel(req: Request, res: Response) {
    const { items } = valid<{ items: { key: string; uploadId?: string }[] }>(lawyerCancelSchema, req.body);
    res.status(200).json(await ClientUploadSvc.cancel(clientWorkspaceOf(req), req.user.userId, req.params.caseId, items));
  }

  static async confirm(req: Request, res: Response) {
    const body = valid<{ items: Parameters<typeof ClientUploadSvc.confirm>[3]; caseId?: string; consultationId?: string }>(lawyerConfirmSchema, req.body);
    const key = req.get("Idempotency-Key");
    if (key !== undefined && (!key.trim() || key.length > 200)) throw new HttpError("Invalid Idempotency-Key header", 400);
    const intent = key === undefined ? undefined : { key, caseId: body.caseId, consultationId: body.consultationId };
    res.status(201).json(await ClientUploadSvc.confirm(clientWorkspaceOf(req), req.user.userId, req.params.caseId, body.items, intent));
  }

  static async listFolders(req: Request, res: Response) {
    const v = valid<{ parentId: string; status: "ACTIVE" | "ARCHIVED" }>(clientListFoldersSchema, req.query, true);
    res.status(200).json(await ClientUploadSvc.listFolders(clientWorkspaceOf(req), req.user.userId, req.params.caseId, v.parentId, v.status));
  }

  static async listArchivedFolders(req: Request, res: Response) {
    res.status(200).json(await ClientUploadSvc.listArchivedFolders(clientWorkspaceOf(req), req.user.userId, req.params.caseId));
  }

  static async folderPath(req: Request, res: Response) {
    res.status(200).json(await ClientUploadSvc.folderPath(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.folderId));
  }

  static async createFolder(req: Request, res: Response) {
    const v = valid<{ name: string; parentId: string | null }>(clientCreateFolderSchema, req.body);
    res.status(201).json(await ClientUploadSvc.createFolder(clientWorkspaceOf(req), req.user.userId, req.params.caseId, v.name, v.parentId));
  }

  static async createFolderTree(req: Request, res: Response) {
    const v = valid<{ paths: string[]; parentId: string | null }>(clientCreateFolderTreeSchema, req.body);
    res.status(201).json(await ClientUploadSvc.createFolderTree(clientWorkspaceOf(req), req.user.userId, req.params.caseId, v.paths, v.parentId));
  }

  static async updateFolder(req: Request, res: Response) {
    const v = valid<{ name?: string; parentId?: string | null }>(clientUpdateFolderSchema, req.body);
    res.status(200).json(await ClientUploadSvc.updateFolder(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.folderId, v));
  }

  static async archiveFolder(req: Request, res: Response) {
    res.status(200).json(await ClientUploadSvc.archiveFolder(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.folderId));
  }

  static async unarchiveFolder(req: Request, res: Response) {
    res.status(200).json(await ClientUploadSvc.unarchiveFolder(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.folderId));
  }

  static async deleteFolder(req: Request, res: Response) {
    await ClientUploadSvc.deleteFolder(clientWorkspaceOf(req), req.user.userId, req.params.caseId, req.params.folderId);
    res.status(204).send();
  }

  static async moveDocuments(req: Request, res: Response) {
    const v = valid<{ ids: string[]; folderId: string | null }>(clientMoveDocumentsSchema, req.body);
    res.status(200).json(await ClientUploadSvc.moveDocuments(clientWorkspaceOf(req), req.user.userId, req.params.caseId, v.ids, v.folderId));
  }
}
