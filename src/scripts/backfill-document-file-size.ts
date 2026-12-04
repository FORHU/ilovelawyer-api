/**
 * Fills Document.fileSize where it is null, from S3 HeadObject on the document's file, so the
 * storage quota (StorageQuotaSvc) counts every stored file (folder upload plan, phase 2). Documents
 * with no file, or whose object is gone, are reported and left null.
 *   Dry run (default):  npx ts-node src/scripts/backfill-document-file-size.ts
 *   Do it:              npx ts-node src/scripts/backfill-document-file-size.ts --apply
 */
import prisma from "../lib/prisma";
import { getObjectSize } from "../utils/s3";

const BATCH = 200;

async function main() {
  const apply = process.argv.includes("--apply");
  let cursor: string | undefined;
  let filled = 0;
  let missing = 0;
  let bytes = 0;
  for (;;) {
    const docs = await prisma.document.findMany({
      where: { fileSize: null, ...(cursor ? { id: { gt: cursor } } : {}) },
      select: { id: true, file: { select: { s3Key: true } } },
      orderBy: { id: "asc" },
      take: BATCH,
    });
    if (!docs.length) break;
    cursor = docs[docs.length - 1]!.id;
    for (const doc of docs) {
      const key = doc.file?.s3Key;
      const size = key ? await getObjectSize(key).catch(() => null) : null;
      if (size === null) {
        missing += 1;
        continue;
      }
      filled += 1;
      bytes += size;
      if (apply) await prisma.document.update({ where: { id: doc.id }, data: { fileSize: size } });
    }
  }
  console.log(
    `${apply ? "Filled" : "Would fill"} ${filled} document size(s), ${(bytes / 1024 ** 3).toFixed(2)} GB in total; ` +
      `${missing} with no file or object left as they are.${apply ? "" : " Pass --apply to write."}`,
  );
}

// Exits explicitly: the services it loads may open connections that would keep it running.
main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
    process.exit();
  });
