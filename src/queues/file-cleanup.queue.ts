import cron from "node-cron";
import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { withCronLock } from "../lib/cron-lock";
import { deleteFromS3 } from "../utils/s3";
import logger from "../utils/logger";

const orphan: Prisma.FileWhereInput = {
  users: { none: {} }, caseDocuments: { none: {} }, transcriptions: { none: {} },
  caseReconstructionAudio: { none: {} }, caseReconstructionTableRead: { none: {} },
  audioOverviews: { none: {} }, caseBriefExports: { none: {} }, generatedDocuments: { none: {} },
};

/** Local tests supply a fake object store. A failure leaves the row flagged for the next run. */
export async function purgeFlaggedFiles(remove = deleteFromS3, now = new Date()) {
  const where: Prisma.FileWhereInput = { fileStatus: "FOR_DELETION", deletedAt: { lt: new Date(now.getTime() - 86_400_000) }, ...orphan };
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

export function scheduleFileCleanup() {
  cron.schedule("15 3 * * *", () => withCronLock("file-cleanup", async () => {
    await prisma.documentUploadGrant.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    if (process.env.PURGE_FLAGGED_S3_FILES === "true") await purgeFlaggedFiles();
  }).catch(err => logger.error("File cleanup failed", { err })), { timezone: "UTC" });
}
