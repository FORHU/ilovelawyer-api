import prisma from "../lib/prisma";
import DocumentSvc from "./document.service";
import StorageQuotaSvc from "./storage-quota.service";
import HttpError from "../utils/http-error";
import { formatBytes } from "../utils/upload-batch-limit";
import logger from "../utils/logger";
import {
  abortMultipartUpload,
  completeMultipartUpload,
  createMultipartUpload,
  getPresignedPartUrl,
  getPresignedUploadUrl,
} from "../utils/s3";
import {
  LAWYER_UPLOAD_MAX_EXPIRY_SECONDS,
  LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND,
  MULTIPART_PART_BYTES,
  MULTIPART_THRESHOLD_BYTES,
  S3_MAX_OBJECT_BYTES,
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

/** One presigned file: a single PUT URL, or for a file over MULTIPART_THRESHOLD_BYTES a multipart
 * upload whose parts the browser PUTs one by one and then completes. */
export type LawyerPresignItem =
  | { key: string; uploadUrl: string }
  | { key: string; multipart: { uploadId: string; partSize: number; parts: { partNumber: number; url: string }[] } };

/** Seconds a lawyer upload's URL and grant stay valid: an hour plus the file's time at a slow
 * line's rate, at most a day. */
export function lawyerUploadExpirySeconds(fileSize: number): number {
  return Math.min(LAWYER_UPLOAD_MAX_EXPIRY_SECONDS, 3600 + Math.ceil(fileSize / LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND));
}

/** Part size for a multipart upload: MULTIPART_PART_BYTES, raised (in whole MB) so the file fits in
 * S3_MAX_PARTS parts. */
export function multipartPartSize(fileSize: number): number {
  const MB = 1024 * 1024;
  return Math.max(MULTIPART_PART_BYTES, Math.ceil(fileSize / S3_MAX_PARTS / MB) * MB);
}

/**
 * The lawyer app's upload endpoints (folder upload plan, phases 2–3): the same presign → S3 PUT →
 * confirm pipeline as /api/documents, but with no 1 GB cap. The lawyer's storage quota is the
 * only limit (StorageQuotaSvc), each file can name a folder, and large files go up in parts
 * (S3 multipart upload). The client app and the old endpoints keep their 1 GB checks.
 */
export default class LawyerUploadSvc {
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
    await LawyerUploadSvc.assertFoldersFit(files.map((f) => f.folderId), caseId, consultationId);
    const tooBig = files.find((f) => f.fileSize > S3_MAX_OBJECT_BYTES);
    if (tooBig) {
      throw new HttpError(`${tooBig.filename} is ${formatBytes(tooBig.fileSize)}; the largest file that can be stored is ${formatBytes(S3_MAX_OBJECT_BYTES)}.`, 400, "FILE_TOO_LARGE");
    }

    // Space first, so a full quota refuses before any multipart upload is started at S3.
    const totalBytes = files.reduce((sum, f) => sum + f.fileSize, 0);
    const planned = files.map((file) => {
      const expiresIn = lawyerUploadExpirySeconds(file.fileSize);
      return { file, key: DocumentSvc.newUploadKey(userId, file.filename, caseId, consultationId), expiresIn, expiresAt: new Date(Date.now() + expiresIn * 1000) };
    });
    await prisma.$transaction(async (tx) => {
      await StorageQuotaSvc.lock(userId, tx);
      await StorageQuotaSvc.assertCanStore(userId, totalBytes, tx);
      await tx.documentUploadGrant.createMany({
        data: planned.map(({ file, key, expiresAt }) => ({
          key,
          userId,
          caseId: caseId ?? null,
          consultationId: consultationId ?? null,
          filename: file.filename,
          contentType: file.contentType,
          fileSize: file.fileSize,
          folderId: file.folderId ?? null,
          quotaReserved: true,
          expiresAt,
        })),
      });
    });

    try {
      return await Promise.all(planned.map(({ file, key, expiresIn }) => LawyerUploadSvc.sign(key, file, expiresIn)));
    } catch (err) {
      // Release the reservation: nothing can be uploaded against it.
      await prisma.documentUploadGrant.updateMany({ where: { key: { in: planned.map((p) => p.key) }, userId }, data: { cancelledAt: new Date() } });
      throw err;
    }
  }

  /** The caller's own open grant for this key: the only uploads they may complete or cancel. */
  private static async openGrant(userId: string, key: string) {
    const grant = await prisma.documentUploadGrant.findFirst({
      where: { key, userId, quotaReserved: true, cancelledAt: null, expiresAt: { gt: new Date() } },
    });
    if (!grant) throw new HttpError("Upload is unavailable for this user", 404);
    return grant;
  }

  /** Assembles a multipart upload's parts into the object, before confirm. S3 checks the upload
   * id belongs to the key. */
  static async completeMultipart(userId: string, key: string, uploadId: string, parts: { partNumber: number; etag: string }[]) {
    await LawyerUploadSvc.openGrant(userId, key);
    try {
      await completeMultipartUpload(key, uploadId, parts);
    } catch (err) {
      logger.warn("Multipart upload completion failed", { key, err });
      throw new HttpError("The upload's parts couldn't be put together. Try uploading the file again.", 409, "MULTIPART_INCOMPLETE");
    }
  }

  /** The upload panel's Cancel: releases each file's reserved space now (not at expiry) and drops
   * any multipart parts already sent. Keys already confirmed or not the caller's are skipped. */
  static async cancel(userId: string, items: { key: string; uploadId?: string }[]) {
    const keys = items.map((i) => i.key);
    const { count } = await prisma.documentUploadGrant.updateMany({
      where: { key: { in: keys }, userId, quotaReserved: true, cancelledAt: null },
      data: { cancelledAt: new Date() },
    });
    await Promise.all(
      items
        .filter((i) => i.uploadId)
        .map((i) => abortMultipartUpload(i.key, i.uploadId!).catch((err) => logger.warn("Multipart abort failed", { key: i.key, err }))),
    );
    return { cancelled: count };
  }

  /** Files already in S3 become documents. Space was reserved at presign, so there's no quota
   * check here: the grant's reservation turns into the document's size in the same transaction. */
  static async confirm(scope: WorkspaceScope, userId: string, items: LawyerConfirmItem[], caseId?: string, consultationId?: string) {
    // A folder deleted since presign: refuse rather than fail on the foreign key.
    await LawyerUploadSvc.assertFoldersFit(items.map((i) => i.folderId), caseId, consultationId);
    return DocumentSvc.createMany(scope, userId, items, caseId, consultationId, { batchLimit: false });
  }
}
