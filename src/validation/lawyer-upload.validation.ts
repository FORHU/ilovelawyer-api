import Joi from "joi";
import { ALLOWED_DOCUMENT_EXTENSIONS, ALLOWED_DOCUMENT_FILENAME_PATTERN, DOCUMENT_UPLOAD_BATCH_MAX } from "../constants";

const UNSUPPORTED_FILE_TYPE_MESSAGE = `Unsupported file type. Supported formats: ${ALLOWED_DOCUMENT_EXTENSIONS.join(", ").toUpperCase()}.`;

const allowedFilename = Joi.string()
  .required()
  .pattern(ALLOWED_DOCUMENT_FILENAME_PATTERN)
  .messages({ "string.pattern.base": UNSUPPORTED_FILE_TYPE_MESSAGE });

/** Bytes of one file. No size cap: lawyer uploads aren't limited by size (decided 2026-12-04). */
const fileSize = Joi.number().integer().min(0);

/** 50 files per request is only how the web app chunks a selection, not a limit on uploads. */
export const lawyerPresignSchema = Joi.object({
  caseId: Joi.string().optional(),
  consultationId: Joi.string().optional(),
  files: Joi.array()
    .items(
      Joi.object({
        filename: allowedFilename,
        contentType: Joi.string().required(),
        fileSize: fileSize.required(),
        folderId: Joi.string().allow(null).optional(),
      }),
    )
    .min(1)
    .max(DOCUMENT_UPLOAD_BATCH_MAX)
    .required(),
});

export const lawyerConfirmSchema = Joi.object({
  caseId: Joi.string().optional(),
  consultationId: Joi.string().optional(),
  items: Joi.array()
    .items(
      Joi.object({
        key: Joi.string().required(),
        name: allowedFilename,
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
