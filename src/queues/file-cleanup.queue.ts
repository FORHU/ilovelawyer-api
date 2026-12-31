import cron from "node-cron";
import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { withCronLock } from "../lib/cron-lock";
import { deleteFromS3, deleteS3Prefix, listS3Folders, listS3Objects } from "../utils/s3";
import logger from "../utils/logger";
import { unreferencedFile } from "../repositories/case-file-cleanup";


/** Local tests supply a fake object store. A failure leaves the row flagged for the next run. */
export async function purgeFlaggedFiles(remove = deleteFromS3, now = new Date()) {
  const where: Prisma.FileWhereInput = { fileStatus: "FOR_DELETION", deletedAt: { lt: new Date(now.getTime() - 86_400_000) }, ...unreferencedFile };
  let after: string | undefined;
  for (;;) {
    const rows: { id: string }[] = await prisma.file.findMany({ where: { ...where, id: { gt: after } }, orderBy: { id: "asc" }, select: { id: true }, take: 100 });
    if (!rows.length) break;
    after = rows[rows.length - 1].id;
    for (const { id } of rows) {
      try {
        await prisma.$transaction(async tx => {
          // FK inserts targeting this File need a key-share lock. Prevent a new reference between
          // the final orphan check and S3 deletion. If the row was reattached first, skip it.
          await tx.$queryRaw`SELECT id FROM "File" WHERE id=${id} FOR UPDATE`;
          const file = await tx.file.findFirst({ where: { ...where, id }, select: { s3Key: true } });
          if (!file) return;
          if (file.s3Key) {
            const stillInChat = await tx.intakeMessage.findFirst({ where: { OR: [{ audioKey: file.s3Key }, { replyAudioKey: file.s3Key }] }, select: { id: true } });
            if (stillInChat) return;
            await remove(file.s3Key);
          }
          await tx.file.delete({ where: { id } });
        }, { timeout: 60_000 });
      } catch (err) { logger.warn("Flagged file purge will retry", { fileId: id, err }); }
    }
  }
}

/** A live grant is consumed in the same transaction that creates its File. Lock an expired
 * grant before removing its bytes, so cleanup cannot race a successful confirmation. */
export async function purgeExpiredUploadGrants(remove = deleteFromS3, now = new Date()) {
  await prisma.documentUploadGrant.deleteMany({ where: { evidenceDraftId: null, expiresAt: { lt: now } } });
  let after: string | undefined;
  for (;;) {
    const rows: { key: string }[] = await prisma.documentUploadGrant.findMany({
      where: { evidenceDraftId: { not: null }, key: { gt: after }, expiresAt: { lt: now } }, orderBy: { key: "asc" }, select: { key: true }, take: 100,
    });
    if (!rows.length) return;
    after = rows[rows.length - 1].key;
    for (const { key } of rows) {
      try {
        await prisma.$transaction(async tx => {
          const acquired = await tx.documentUploadGrant.deleteMany({ where: { key, evidenceDraftId: { not: null }, expiresAt: { lt: now } } });
          if (!acquired.count) return;
          // HEIC verification may have written a converted object before a failed transaction.
          if (!key.includes("/pending-evidence/")) throw new Error("Invalid draft cleanup key");
          const snapshot = key.replace("/pending-evidence/", "/");
          const keys = /\.heic$/i.test(snapshot) ? [key, snapshot, snapshot.replace(/\.heic$/i, ".jpg")] : [key, snapshot];
          for (const objectKey of keys) {
            if (!await tx.file.findUnique({ where: { s3Key: objectKey }, select: { id: true } })) await remove(objectKey);
          }
        }, { timeout: 60_000 });
      } catch (err) { logger.warn("Expired upload cleanup will retry", { err }); }
    }
  }
}

/** Segment copies follow the original (video analysis plan): video-segments/<documentId>/ holds a
 * video's segment files for as long as its document exists, for the chat tool's closer looks.
 * Documents are deleted down many paths (the case, the account, the organization), and the job row
 * goes with the document, so this sweep removes the segment files of documents that are gone. */
export async function purgeOrphanVideoSegments(removeFolder = deleteS3Prefix, listFolders = listS3Folders) {
  // One entry per document folder (video-segments/<documentId>/), not every frame in it: an hour
  // of video is about 7,000 objects, so listing them all would grow without bound.
  const folders = await listFolders("video-segments/");
  const byDocument = new Map<string, string>();
  for (const folder of folders) {
    const documentId = folder.split("/")[1];
    if (documentId) byDocument.set(documentId, folder);
  }
  const ids = [...byDocument.keys()];
  let removed = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const batch = ids.slice(i, i + 500);
    const rows = await prisma.document.findMany({ where: { id: { in: batch } }, select: { id: true } });
    const live = new Set(rows.map((r) => r.id));
    for (const id of batch) {
      if (live.has(id)) continue;
      try {
        removed += await removeFolder(byDocument.get(id)!);
      } catch (err) { logger.warn("Video segment purge will retry", { documentId: id, err }); }
    }
  }
  if (removed) logger.info("Removed video segments of deleted documents", { removed });
  return removed;
}

/** transcribe-audio/ holds MediaConvert's audio copy of a mov, avi or mkv only while Transcribe
 * reads it, and extraction removes it after. One older than a day was left by a worker that
 * stopped mid-way: it's no one's file, in any environment, so this runs whatever the purge flag. */
export async function purgeLeftoverTranscribeAudio(remove = deleteFromS3, list = listS3Objects, now = new Date()) {
  const before = now.getTime() - 24 * 60 * 60 * 1000;
  let removed = 0;
  for (const { key, lastModified } of await list("transcribe-audio/")) {
    if (lastModified.getTime() >= before) continue;
    try {
      await remove(key);
      removed += 1;
    } catch (err) { logger.warn("Leftover transcription audio purge will retry", { key, err }); }
  }
  if (removed) logger.info("Removed leftover transcription audio", { removed });
  return removed;
}

export function scheduleFileCleanup() {
  cron.schedule("15 3 * * *", () => withCronLock("file-cleanup", async () => {
    await purgeExpiredUploadGrants();
    await purgeLeftoverTranscribeAudio().catch(err => logger.error("Transcription audio purge failed", { err }));
    if (process.env.PURGE_FLAGGED_S3_FILES === "true") {
      await purgeFlaggedFiles();
      // Same switch: a bucket another environment also writes to must not lose its segments to a
      // database that doesn't know their documents.
      await purgeOrphanVideoSegments().catch(err => logger.error("Video segment purge failed", { err }));
    }
  }).catch(err => logger.error("File cleanup failed", { err })), { timezone: "UTC" });
}
