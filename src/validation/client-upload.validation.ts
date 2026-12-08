import Joi from "joi";
import { BULK_ACTION_MAX } from "../constants";
import { folderName } from "./folder.validation";

/** The client app's folder bodies: the case comes from the route (/cases/:caseId/...), so there's
 * no caseId / consultationId here, unlike /api/folders. */
export const clientListFoldersSchema = Joi.object({
  parentId: Joi.string().default("root"),
  status: Joi.string().valid("ACTIVE", "ARCHIVED").default("ACTIVE"),
});

export const clientCreateFolderSchema = Joi.object({
  name: folderName.required(),
  parentId: Joi.string().allow(null).default(null),
});

export const clientCreateFolderTreeSchema = Joi.object({
  parentId: Joi.string().allow(null).default(null),
  paths: Joi.array().items(Joi.string().trim().min(1)).min(1).required(),
});

export const clientUpdateFolderSchema = Joi.object({
  name: folderName,
  parentId: Joi.string().allow(null),
}).or("name", "parentId");

export const clientMoveDocumentsSchema = Joi.object({
  ids: Joi.array().items(Joi.string()).min(1).max(BULK_ACTION_MAX).required(),
  folderId: Joi.string().allow(null).required(),
});
