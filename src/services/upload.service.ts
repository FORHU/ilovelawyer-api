import prisma from "../lib/prisma";
import DocumentSvc from "./document.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  getPresignedPartUrl,
  getObjectSize,
  getPresignedUploadUrl,
  listMultipartParts,
} from "../utils/s3";
import { getRequestContext } from "../lib/request-context";
import {
  LAWYER_UPLOAD_MAX_EXPIRY_SECONDS,
  LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND,
  MULTIPART_PART_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  S3_MAX_PARTS,
} from "../constants";
import type { WorkspaceScope } from "../utils/workspace";

export interface LawyerPresignFile {
  filename: string;
  contentType: string;
  fileSize: number;
  folderId?: string | null;
}

export interface LawyerConfirmItem {
  key: string;
  name: string;
  contentType?: string;
  fileSize?: number;
  folderId?: string | null;
  category?: string;
  documentType?: string;
}

/** One part of a multipart upload as the browser reports it. etag is missing, null or empty when
 * the browser couldn't read the part's ETag response header (a bucket whose CORS rule doesn't
 * expose ETag, issue #845); the API then reads every part from S3 instead. */
export interface CompletedPartInput {
  partNumber: number;
  etag?: string | null;
}

/** What a lawyer or client sees when a multipart upload can't be completed: on a definite failure
 * (409 MULTIPART_INCOMPLETE, the upload aborted, so "try again" means uploading the file again) and
 * on a transient one (503 MULTIPART_RETRYABLE, the upload kept, so the app retries complete). */
export const UPLOAD_NOT_FINISHED_MESSAGE = {
  en: "Upload couldn't be finished. Please try again or contact support.",
  ko: "업로드를 완료하지 못했습니다. 다시 시도하거나 고객센터에 문의해 주세요.",
};

function uploadNotFinished(): HttpError {
  const message = getRequestContext()?.tenantCode() === "KR" ? UPLOAD_NOT_FINISHED_MESSAGE.ko : UPLOAD_NOT_FINISHED_MESSAGE.en;
  return new HttpError(message, 409, "MULTIPART_INCOMPLETE");
}

/** Seconds a client should wait before calling complete again after a 503 MULTIPART_RETRYABLE. */
export const MULTIPART_RETRY_AFTER_SECONDS = 2;

/** A transient S3 failure: nothing was aborted, the grant and upload id stay open, and the same
 * complete can be sent again after Retry-After. */
function uploadRetryable(): HttpError {
  const error = uploadNotFinished();
  error.statusCode = 503;
  error.code = "MULTIPART_RETRYABLE";
  // Both names, in seconds: for an app that can't read the Retry-After header cross-origin.
  error.details = { retryAfter: MULTIPART_RETRY_AFTER_SECONDS, retryAfterSeconds: MULTIPART_RETRY_AFTER_SECONDS };
  error.headers = { "Retry-After": String(MULTIPART_RETRY_AFTER_SECONDS) };
  return error;
}

/** The parts a multipart upload of `fileSize` bytes was signed for (see UploadSvc.sign): number
 * and exact size of each. `partSize` is the size stored on the grant at presign; a grant from
 * before it was stored has none, and gets the size the current constants give. */
export function expectedMultipartParts(fileSize: number, storedPartSize?: number | null): { partNumber: number; size: number }[] {
  const partSize = storedPartSize || multipartPartSize(fileSize);
  const count = Math.max(1, Math.ceil(fileSize / partSize));
  return Array.from({ length: count }, (_, i) => ({ partNumber: i + 1, size: i === count - 1 ? fileSize - partSize * (count - 1) : partSize }));
}

/** A multipart upload that can't be completed as it stands: retrying complete won't help. */
class MultipartGap extends Error {}

/** Whether a later attempt may succeed, so the upload must be kept: anything but a known definite
 * failure. Definite: a MultipartGap, or an S3 4xx (InvalidPart, EntityTooSmall, NoSuchUpload,
 * AccessDenied, ...). Transient: a 5xx or 429, S3's named transient errors whatever the status
 * (CompleteMultipartUpload can answer 200 with an InternalError body), throttling, timeouts,
 * network errors, and any error that isn't recognised: an unknown error never costs the user their
 * parts, and an app that gives up cancels the upload, which aborts it. */
export function isTransientS3Error(err: unknown): boolean {
  if (err instanceof MultipartGap) return false;
  const e = err as { $metadata?: { httpStatusCode?: number }; $retryable?: unknown; name?: string; code?: string } | null;
  if (e?.$retryable) return true;
  if (e?.name && /^(InternalError|ServiceUnavailable|SlowDown|RequestTimeout)$|throttl|timeout/i.test(e.name)) return true;
  if (e?.code && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|ENOTFOUND|UND_ERR_)/.test(e.code)) return true;
  const status = e?.$metadata?.httpStatusCode;
  if (status !== undefined && status >= 400 && status < 500 && status !== 429) return false;
  return true;
}

/** Completes running in this process, by key and upload id (see UploadSvc.completeMultipart). */
const completesInFlight = new Map<string, Promise<void>>();

/** HeadObject found nothing at the key. */
function isNoSuchKey(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404;
}

function isAccessDenied(err: unknown): boolean {
  const e = err as { name?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "AccessDenied" || e?.$metadata?.httpStatusCode === 403;
}

/** S3 no longer knows this multipart upload: it was completed or aborted. */
function isNoSuchUpload(err: unknown): boolean {
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } } | null;
  return e?.name === "NoSuchUpload" || e?.Code === "NoSuchUpload" || e?.$metadata?.httpStatusCode === 404;
}

/** One presigned file: a single PUT URL, or for a file over MULTIPART_THRESHOLD_BYTES a multipart
 * upload whose parts the browser PUTs one by one and then completes. */
export type LawyerPresignItem =
  | { key: string; uploadUrl: string }
  | { key: string; multipart: { uploadId: string; partSize: number; parts: { partNumber: number; url: string }[] } };

/** Seconds a lawyer upload's URL and grant stay valid: an hour plus the file's time at a slow
 * line's rate, at most a day. */
export function uploadExpirySeconds(fileSize: number): number {
  return Math.min(LAWYER_UPLOAD_MAX_EXPIRY_SECONDS, 3600 + Math.ceil(fileSize / LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND));
}

/** Part size for a multipart upload: MULTIPART_PART_BYTES, raised (in whole MB) so the file fits in
 * S3_MAX_PARTS parts. */
export function multipartPartSize(fileSize: number): number {
  const MB = 1024 * 1024;
  return Math.max(MULTIPART_PART_BYTES, Math.ceil(fileSize / S3_MAX_PARTS / MB) * MB);
}

/**
 * The upload pipeline behind the lawyer app's /api/lawyer/uploads and the client app's
 * /api/client/cases/:caseId/uploads (client upload parity plan): the same presign → S3 PUT →
 * confirm pipeline as /api/documents, but with no size limit at all — not per file, per upload, per
 * lawyer or per plan (decided 2026-12-04). Each file can name a folder, and large files go up in parts
 * (S3 multipart upload).
 */
export default class UploadSvc {
  /** Each named folder must be in the upload's case, or — with no case — its consultation. */
  static async assertFoldersFit(folderIds: (string | null | undefined)[], caseId?: string, consultationId?: string) {
    const ids = [...new Set(folderIds.filter((id): id is string => !!id))];
    if (!ids.length) return;
    const folders = await prisma.folder.findMany({ where: { id: { in: ids } }, select: { id: true, caseId: true, consultationId: true } });
    const fits = (f: { caseId: string | null; consultationId: string | null }) =>
      caseId ? f.caseId === caseId : !!consultationId && !f.caseId && f.consultationId === consultationId;
    if (folders.length !== ids.length || !folders.every(fits)) throw new HttpError("Folder not found", 404);
  }

  /** Signs one file's upload: a single PUT, or a multipart upload with every part's URL. */
  private static async sign(key: string, file: LawyerPresignFile, expiresIn: number): Promise<LawyerPresignItem> {
    if (file.fileSize <= MULTIPART_THRESHOLD_BYTES) {
      return { key, uploadUrl: await getPresignedUploadUrl(key, file.contentType, file.fileSize, expiresIn) };
    }
    const uploadId = await createMultipartUpload(key, file.contentType);
    const partSize = multipartPartSize(file.fileSize);
    const count = Math.ceil(file.fileSize / partSize);
    const parts = await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const size = i === count - 1 ? file.fileSize - partSize * (count - 1) : partSize;
        return { partNumber: i + 1, url: await getPresignedPartUrl(key, uploadId, i + 1, size, expiresIn) };
      }),
    );
    return { key, multipart: { uploadId, partSize, parts } };
  }

  static async presign(
    scope: WorkspaceScope,
    userId: string,
    files: LawyerPresignFile[],
    caseId?: string,
    consultationId?: string,
  ): Promise<LawyerPresignItem[]> {
    await DocumentSvc.assertCanUploadTo(scope, userId, caseId, consultationId);
    await UploadSvc.assertFoldersFit(files.map((f) => f.folderId), caseId, consultationId);
    const planned = files.map((file) => {
      const expiresIn = uploadExpirySeconds(file.fileSize);
      return { file, key: DocumentSvc.newUploadKey(userId, file.filename, caseId, consultationId), expiresIn, expiresAt: new Date(Date.now() + expiresIn * 1000) };
    });
    // The grants confirm checks each file against (destination, name, size, type, folder).
    await prisma.documentUploadGrant.createMany({
      data: planned.map(({ file, key, expiresAt }) => ({
        key,
        userId,
        caseId: caseId ?? null,
        consultationId: consultationId ?? null,
        filename: file.filename,
        contentType: file.contentType,
        fileSize: file.fileSize,
        partSize: file.fileSize > MULTIPART_THRESHOLD_BYTES ? multipartPartSize(file.fileSize) : null,
        folderId: file.folderId ?? null,
        expiresAt,
      })),
    });

    try {
      return await Promise.all(planned.map(({ file, key, expiresIn }) => UploadSvc.sign(key, file, expiresIn)));
    } catch (err) {
      // Nothing can be uploaded against these grants now.
      await prisma.documentUploadGrant.updateMany({ where: { key: { in: planned.map((p) => p.key) }, userId }, data: { cancelledAt: new Date() } });
      throw err;
    }
  }

  /** The caller's own open grant for this key: the only uploads they may complete or cancel. */
  private static async openGrant(userId: string, key: string) {
    const grant = await prisma.documentUploadGrant.findFirst({
      where: { key, userId, evidenceDraftId: null, cancelledAt: null, expiresAt: { gt: new Date() } },
    });
    if (!grant) throw new HttpError("Upload is unavailable for this user", 404);
    return grant;
  }

  /** Assembles a multipart upload's parts into the object, before confirm. Only the caller's own
   * open grant's key can be completed, and S3 checks the upload id belongs to the key. The part
   * numbers sent must be exactly the parts the grant's file was signed for. When every part came
   * with its ETag those are sent as they are; when any part's ETag is missing (the browser couldn't
   * read the header, issue #845) every part is taken from S3 ListParts instead.
   * - A transient S3 error (5xx, SlowDown, throttling, timeout, network) is a 503
   *   MULTIPART_RETRYABLE with Retry-After. Nothing is aborted: the grant and the upload id stay
   *   open, and the same complete can be sent again.
   * - A replay after an earlier call really completed (its response was lost): S3 no longer knows
   *   the upload id, but the object is at the key at the grant's size, so this is a success. Only
   *   confirm creates the document, once per grant (it consumes the grant).
   * - S3 no longer knows the upload and there is no object: 409 MULTIPART_INCOMPLETE (nothing left
   *   to abort).
   * - Any other definite failure (a missing or wrong-size part, a part S3 refuses: an S3 4xx) is a
   *   409 MULTIPART_INCOMPLETE and aborts the upload, so its parts don't sit in the bucket, and the
   *   file has to be uploaded again. An error that isn't recognised counts as transient. */
  static async completeMultipart(userId: string, key: string, uploadId: string, parts: CompletedPartInput[]) {
    const grant = await UploadSvc.openGrant(userId, key);
    // A second complete of the same upload while the first is still running (an app retrying after
    // its request timed out) waits for the first and gets its answer, rather than racing it: S3
    // could tell it NoSuchUpload before the object exists. One API process per stack.
    const inFlightKey = `${key}\n${uploadId}`;
    const running = completesInFlight.get(inFlightKey);
    if (running) return running;
    const attempt = UploadSvc.completeOnce(grant, key, uploadId, parts).finally(() => completesInFlight.delete(inFlightKey));
    completesInFlight.set(inFlightKey, attempt);
    return attempt;
  }

  private static async completeOnce(grant: { fileSize: number; partSize: number | null }, key: string, uploadId: string, parts: CompletedPartInput[]) {
    try {
      const expected = expectedMultipartParts(grant.fileSize, grant.partSize);
      const sent = parts.map((p) => p.partNumber).sort((a, b) => a - b);
      if (sent.length !== expected.length || sent.some((n, i) => n !== i + 1)) {
        throw new MultipartGap(`Parts sent (${sent.join(", ")}) are not the ${expected.length} parts the file was signed for`);
      }
      const fromS3 = !parts.every((p) => p.etag);
      const complete = fromS3
        ? await UploadSvc.partsFromS3(key, uploadId, expected)
        : parts.map((p) => ({ partNumber: p.partNumber, etag: p.etag! }));
      await completeMultipartUpload(key, uploadId, complete);
      if (fromS3) logger.info("Multipart upload completed from S3 ListParts (browser sent no ETag)", { key, parts: expected.length });
    } catch (err) {
      if (isNoSuchUpload(err)) {
        // The upload is gone: completed (a replay whose first response was lost) or aborted. There
        // is nothing to abort either way.
        let headErr: unknown;
        try {
          if ((await getObjectSize(key)) === grant.fileSize) {
            logger.info("Multipart complete replayed after the upload was already completed", { key, uploadId });
            return;
          }
        } catch (e) {
          headErr = e;
        }
        const transient = headErr !== undefined && !isNoSuchKey(headErr) && isTransientS3Error(headErr);
        logger.warn("Multipart upload completion failed: S3 no longer has the upload", { key, uploadId, transient, err, headErr });
        throw transient ? uploadRetryable() : uploadNotFinished();
      }
      const transient = isTransientS3Error(err);
      if (isAccessDenied(err)) {
        logger.error("S3 refused a multipart call: the API's role needs s3:ListMultipartUploadParts and s3:AbortMultipartUpload on the bucket (scripts/s3/README.md)", { key, uploadId, err });
      }
      logger.warn("Multipart upload completion failed", { key, uploadId, transient, err });
      if (transient) throw uploadRetryable();
      await abortMultipartUpload(key, uploadId).catch((abortErr) => logger.warn("Multipart abort failed", { key, err: abortErr }));
      throw uploadNotFinished();
    }
  }

  /** The ETag S3 holds for each expected part: only parts S3 lists for this upload are used, and
   * each must be there at its signed size. Throws on any gap. */
  private static async partsFromS3(key: string, uploadId: string, expected: { partNumber: number; size: number }[]) {
    const inS3 = new Map((await listMultipartParts(key, uploadId)).map((p) => [p.partNumber, p]));
    const missing = expected.filter((p) => !inS3.has(p.partNumber)).map((p) => p.partNumber);
    if (missing.length) throw new MultipartGap(`S3 has no part ${missing.join(", ")} of ${expected.length}`);
    const wrongSize = expected.filter((p) => { const size = inS3.get(p.partNumber)!.size; return size !== null && size !== p.size; });
    if (wrongSize.length) throw new MultipartGap(`S3's parts ${wrongSize.map((p) => p.partNumber).join(", ")} are not their signed size`);
    return expected.map((p) => ({ partNumber: p.partNumber, etag: inS3.get(p.partNumber)!.etag }));
  }

  /** The upload panel's Cancel: closes each file's grant now (not at expiry) and drops any
   * multipart parts already sent. Keys already confirmed or not the caller's are skipped. */
  static async cancel(userId: string, items: { key: string; uploadId?: string }[]) {
    const keys = items.map((i) => i.key);
    const { count } = await prisma.documentUploadGrant.updateMany({
      where: { key: { in: keys }, userId, evidenceDraftId: null, cancelledAt: null },
      data: { cancelledAt: new Date() },
    });
    await Promise.all(
      items
        .filter((i) => i.uploadId)
        .map((i) => abortMultipartUpload(i.key, i.uploadId!).catch((err) => logger.warn("Multipart abort failed", { key: i.key, err }))),
    );
    return { cancelled: count };
  }

  /** Files already in S3 become documents, each checked against its grant from presign. */
  static async confirm(scope: WorkspaceScope, userId: string, items: LawyerConfirmItem[], caseId?: string, consultationId?: string) {
    // A folder deleted since presign: refuse rather than fail on the foreign key.
    await UploadSvc.assertFoldersFit(items.map((i) => i.folderId), caseId, consultationId);
    return DocumentSvc.createMany(scope, userId, items, caseId, consultationId);
  }

  /** POST /lawyer/uploads/confirm: like `confirm`, but each file is checked on its own (#888), so
   * one file that isn't what its extension says doesn't keep the others out. Returns the
   * documents made and the files refused, each with its reason; a refused file's grant stays
   * open for the client to release. */
  static async confirmEach(scope: WorkspaceScope, userId: string, items: LawyerConfirmItem[], caseId?: string, consultationId?: string) {
    await UploadSvc.assertFoldersFit(items.map((i) => i.folderId), caseId, consultationId);
    return DocumentSvc.createEach(scope, userId, items, caseId, consultationId);
  }
}
