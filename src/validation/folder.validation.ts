import Joi from "joi";
import { FOLDER_NAME_MAX_LENGTH } from "../constants";

/** A folder name: trimmed, 1–255 characters, no slash (a slash separates path segments in a folder
 * upload, so a name holding one could never be told apart from two folders). */
export const folderName = Joi.string()
  .trim()
  .min(1)
  .max(FOLDER_NAME_MAX_LENGTH)
  .pattern(/^[^/\\]+$/)
  .invalid(".", "..")
  .messages({ "string.pattern.base": "A folder name can't contain / or \\" });

/** Exactly one of caseId / consultationId, as the Folder_one_owner_check constraint requires. */
const owner = {
  caseId: Joi.string(),
  consultationId: Joi.string(),
};

export const listFoldersSchema = Joi.object({
  ...owner,
  // "root" (or absent) = the top level.
  parentId: Joi.string().default("root"),
  status: Joi.string().valid("ACTIVE", "ARCHIVED").default("ACTIVE"),
}).xor("caseId", "consultationId");

export const listArchivedFoldersSchema = Joi.object({ ...owner }).xor("caseId", "consultationId");

export const createFolderSchema = Joi.object({
  ...owner,
  name: folderName.required(),
  parentId: Joi.string().allow(null),
}).xor("caseId", "consultationId");

/** A folder upload's directory paths, relative to `parentId` (or the root): "Evidence",
 * "Evidence/2024". Parents are created for any path whose parent isn't listed. */
export const createFolderTreeSchema = Joi.object({
  ...owner,
  parentId: Joi.string().allow(null),
  paths: Joi.array().items(Joi.string().trim().min(1)).min(1).required(),
}).xor("caseId", "consultationId");

export const updateFolderSchema = Joi.object({
  name: folderName,
  // null = move to the top level.
  parentId: Joi.string().allow(null),
}).or("name", "parentId");
