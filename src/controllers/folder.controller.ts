import { Request, Response } from "express";
import FolderSvc from "../services/folder.service";
import HttpError from "../utils/http-error";
import { workspaceOf } from "../utils/workspace";
import {
  createFolderSchema,
  createFolderTreeSchema,
  listArchivedFoldersSchema,
  listFoldersSchema,
  updateFolderSchema,
} from "../validation/folder.validation";

export default class FolderCtrl {
  /** GET /api/folders?caseId=|consultationId=&parentId=root|<id>&status= */
  static async list(req: Request, res: Response) {
    const { error, value } = listFoldersSchema.validate(req.query, { convert: true });
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await FolderSvc.list(workspaceOf(req), req.user.userId, value));
  }

  /** GET /api/folders/archived?caseId=|consultationId= — the Archived view's folders. */
  static async listArchived(req: Request, res: Response) {
    const { error, value } = listArchivedFoldersSchema.validate(req.query, { convert: true });
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await FolderSvc.listArchived(workspaceOf(req), req.user.userId, value));
  }

  /** GET /api/folders/:id/path — the breadcrumb, top level first. */
  static async path(req: Request, res: Response) {
    return res.status(200).json(await FolderSvc.path(workspaceOf(req), req.user.userId, req.params.id));
  }

  /** POST /api/folders — "New folder". */
  static async create(req: Request, res: Response) {
    const { error, value } = createFolderSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    return res.status(201).json(await FolderSvc.create(workspaceOf(req), req.user.userId, value));
  }

  /** POST /api/folders/tree — a folder upload's directory tree. */
  static async createTree(req: Request, res: Response) {
    const { error, value } = createFolderTreeSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    return res.status(201).json(await FolderSvc.createTree(workspaceOf(req), req.user.userId, value));
  }

  /** PATCH /api/folders/:id — rename and/or move. */
  static async update(req: Request, res: Response) {
    const { error, value } = updateFolderSchema.validate(req.body);
    if (error) throw new HttpError(error.message, 400);
    return res.status(200).json(await FolderSvc.update(workspaceOf(req), req.user.userId, req.params.id, value));
  }

  static async archive(req: Request, res: Response) {
    return res.status(200).json(await FolderSvc.archive(workspaceOf(req), req.user.userId, req.params.id));
  }

  static async unarchive(req: Request, res: Response) {
    return res.status(200).json(await FolderSvc.unarchive(workspaceOf(req), req.user.userId, req.params.id));
  }

  static async delete(req: Request, res: Response) {
    await FolderSvc.remove(workspaceOf(req), req.user.userId, req.params.id);
    return res.status(204).send();
  }
}
