import Joi from "joi";
import {
  ALLOWED_DOCUMENT_EXTENSIONS,
  ALLOWED_DOCUMENT_FILENAME_PATTERN,
  CLIENT_DOCUMENT_EXTENSIONS,
  CLIENT_DOCUMENT_FILENAME_PATTERN,
  DOCUMENT_UPLOAD_BATCH_MAX,
} from "../constants";

const filenameOf = (pattern: RegExp, extensions: string[]) =>
  Joi.string()
    .required()
    .pattern(pattern)
    .messages({ "string.pattern.base": `Unsupported file type. Supported formats: ${extensions.join(", ").toUpperCase()}.` });

const allowedFilename = filenameOf(ALLOWED_DOCUMENT_FILENAME_PATTERN, ALLOWED_DOCUMENT_EXTENSIONS);
/** The client app's uploads: the same, without the macro-enabled Excel formats. */
const clientFilename = filenameOf(CLIENT_DOCUMENT_FILENAME_PATTERN, CLIENT_DOCUMENT_EXTENSIONS);

/** Bytes of one file. No size cap: lawyer uploads aren't limited by size (decided 2026-12-04). */
const fileSize = Joi.number().integer().min(0);

/** 50 files per request is only how the web app chunks a selection, not a limit on uploads. */
const presignSchema = (filename: Joi.StringSchema) => Joi.object({
  caseId: Joi.string().optional(),
  consultationId: Joi.string().optional(),
  files: Joi.array()
    .items(
      Joi.object({
        filename,
        contentType: Joi.string().required(),
        fileSize: fileSize.required(),
        folderId: Joi.string().allow(null).optional(),
      }),
    )
    .min(1)
    .max(DOCUMENT_UPLOAD_BATCH_MAX)
    .required(),
});

export const lawyerPresignSchema = presignSchema(allowedFilename);
export const clientPresignSchema = presignSchema(clientFilename);

const confirmSchema = (name: Joi.StringSchema) => Joi.object({
  caseId: Joi.string().optional(),
  consultationId: Joi.string().optional(),
  items: Joi.array()
    .items(
      Joi.object({
        key: Joi.string().required(),
        name,
        contentType: Joi.string().optional(),
        fileSize: fileSize.optional(),
        folderId: Joi.string().allow(null).optional(),
        // A folder upload's top-level folder name: set, it makes extraction skip AI categorization.
        category: Joi.string().trim().max(255).optional(),
        documentType: Joi.string().max(255).optional(),
      }),
    )
    .min(1)
    .max(DOCUMENT_UPLOAD_BATCH_MAX)
    .required(),
});

export const lawyerConfirmSchema = confirmSchema(allowedFilename);
export const clientConfirmSchema = confirmSchema(clientFilename);

/** A multipart upload's parts, as S3 returned their ETags to the browser — used by both the lawyer
 * and the client complete routes. A part's etag may be missing, null or empty when the browser
 * couldn't read the ETag header (issue #845): the API then completes from S3 ListParts. */
export const lawyerCompleteMultipartSchema = Joi.object({
  key: Joi.string().required(),
  uploadId: Joi.string().required(),
  parts: Joi.array()
    .items(Joi.object({ partNumber: Joi.number().integer().min(1).max(10_000).required(), etag: Joi.string().allow(null, "").optional() }))
    .min(1)
    .max(10_000)
    .unique("partNumber")
    .required(),
});

/** Uploads the panel's Cancel stopped before confirm. */
export const lawyerCancelSchema = Joi.object({
  items: Joi.array()
    .items(Joi.object({ key: Joi.string().required(), uploadId: Joi.string().optional() }))
    .min(1)
    .max(DOCUMENT_UPLOAD_BATCH_MAX)
    .required(),
});
