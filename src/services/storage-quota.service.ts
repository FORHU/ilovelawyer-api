import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";
import { formatBytes } from "../utils/upload-batch-limit";
import { DEFAULT_STORAGE_LIMIT_BYTES } from "../constants";

type DbClient = Prisma.TransactionClient | typeof prisma;

export interface StorageUsage {
  /** Bytes of every document the lawyer uploaded, in any case, consultation or firm, any status. */
  usedBytes: number;
  /** Bytes presigned through the lawyer upload endpoints and not yet confirmed or expired. */
  reservedBytes: number;
  /** The lawyer's tier limit; null = unlimited. */
  limitBytes: number | null;
}

/**
 * A lawyer's storage: the only limit on uploads through /api/lawyer/uploads (folder upload plan,
 * phase 2). Counted per lawyer (decided 2026-12-04): the documents they uploaded, wherever they
 * are. Archived documents count, as they still sit in S3. The limit is their tier's
 * PaymentPlan.storageLimitBytes; a lawyer with no tier gets Standard's 15 GB.
 */
export default class StorageQuotaSvc {
  static async limitFor(userId: string, db: DbClient = prisma): Promise<number | null> {
    const user = await db.user.findUnique({
      where: { id: userId },
      select: { paymentPlanId: true, paymentPlan: { select: { storageLimitBytes: true } } },
    });
    if (!user?.paymentPlanId || !user.paymentPlan) return DEFAULT_STORAGE_LIMIT_BYTES;
    return user.paymentPlan.storageLimitBytes;
  }

  static async usedBytes(userId: string, db: DbClient = prisma): Promise<number> {
    const [row] = await db.$queryRaw<Array<{ used: number }>>`
      SELECT COALESCE(SUM("fileSize"), 0)::float8 AS used FROM "Document" WHERE "userId" = ${userId}`;
    return Number(row?.used ?? 0);
  }

  static async reservedBytes(userId: string, db: DbClient = prisma): Promise<number> {
    const result = await db.documentUploadGrant.aggregate({
      where: { userId, quotaReserved: true, cancelledAt: null, expiresAt: { gt: new Date() } },
      _sum: { fileSize: true },
    });
    return result._sum.fileSize ?? 0;
  }

  static async usage(userId: string, db: DbClient = prisma): Promise<StorageUsage> {
    const [usedBytes, reservedBytes, limitBytes] = await Promise.all([
      StorageQuotaSvc.usedBytes(userId, db),
      StorageQuotaSvc.reservedBytes(userId, db),
      StorageQuotaSvc.limitFor(userId, db),
    ]);
    return { usedBytes, reservedBytes, limitBytes };
  }

  /** Usage plus a breakdown by case, largest first; documents outside any case are one row with
   * caseId null. For the storage bar and its breakdown. */
  static async usageWithBreakdown(userId: string) {
    const [usage, rows] = await Promise.all([
      StorageQuotaSvc.usage(userId),
      prisma.$queryRaw<Array<{ caseId: string | null; caseName: string | null; bytes: number; documentCount: number }>>`
        SELECT d."caseId", c."caseName", COALESCE(SUM(d."fileSize"), 0)::float8 AS bytes, COUNT(*)::int AS "documentCount"
        FROM "Document" d LEFT JOIN "Case" c ON c.id = d."caseId"
        WHERE d."userId" = ${userId}
        GROUP BY d."caseId", c."caseName"
        ORDER BY bytes DESC`,
    ]);
    return { ...usage, byCase: rows.map((r) => ({ ...r, bytes: Number(r.bytes) })) };
  }

  /** Serializes one lawyer's quota checks (call inside a transaction), so two uploads started at
   * once can't both fit into the same free space. */
  static async lock(userId: string, tx: Prisma.TransactionClient) {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`storage-quota:${userId}`}))`;
  }

  /** 413 STORAGE_LIMIT_REACHED when `bytes` more would take the lawyer past their limit. Call
   * after lock() in the transaction that then reserves the space. */
  static async assertCanStore(userId: string, bytes: number, tx: Prisma.TransactionClient) {
    const { usedBytes, reservedBytes, limitBytes } = await StorageQuotaSvc.usage(userId, tx);
    if (limitBytes === null || usedBytes + reservedBytes + bytes <= limitBytes) return;
    const freeBytes = Math.max(0, limitBytes - usedBytes - reservedBytes);
    throw new HttpError(
      `This upload is ${formatBytes(bytes)}; you have ${formatBytes(freeBytes)} of storage free (${formatBytes(limitBytes)} on your plan).`,
      413,
      "STORAGE_LIMIT_REACHED",
      { requestedBytes: bytes, usedBytes, reservedBytes, limitBytes, freeBytes },
    );
  }
}
