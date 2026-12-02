import { createHash, randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import HttpError from "../utils/http-error";

export const LEGACY_KR_TRANSFER_VERSION = "kr-ai-transfer-2026-12-v1";

type Transaction = Prisma.TransactionClient;

async function lockNotice(tx: Transaction) {
  const rows = await tx.$queryRaw<Array<{ tenantCode: string; draftEn: string; draftKo: string; revision: number; currentVersion: string | null }>>`
    SELECT "tenantCode", "draftEn", "draftKo", "revision", "currentVersion"
    FROM "KrAiTransferNotice" WHERE "tenantCode" = 'KR' FOR UPDATE
  `;
  if (!rows[0]) throw new HttpError("Notice configuration is unavailable.", 503);
  return rows[0];
}

async function state(tx: Transaction) {
  const row = await tx.krAiTransferNotice.findUniqueOrThrow({ where: { tenantCode: "KR" } });
  const published = row.currentVersion
    ? await tx.krAiTransferNoticeVersion.findUnique({ where: { version: row.currentVersion } })
    : null;
  return {
    draft: { en: row.draftEn, ko: row.draftKo, revision: row.revision },
    published: published ? { en: published.en, ko: published.ko, version: published.version, publishedAt: published.publishedAt, publishedById: published.publishedById } : null,
    legacyImportAvailable: !row.currentVersion && process.env.KR_PUBLISHED_AI_TRANSFER_VERSION === LEGACY_KR_TRANSFER_VERSION,
  };
}

function checkRevision(actual: number, expected: unknown) {
  if (!Number.isInteger(expected) || actual !== expected) {
    throw new HttpError("The draft has changed. Reload and try again.", 409, "NOTICE_DRAFT_STALE");
  }
}

function checkText(en: unknown, ko: unknown): asserts en is string {
  if (typeof en !== "string" || typeof ko !== "string" || en.length > 30000 || ko.length > 30000) {
    throw new HttpError("Both notices must be text of at most 30,000 characters.", 400);
  }
}

export default class KrAiTransferNoticeSvc {
  static async get() {
    return state(prisma);
  }

  static async current() {
    return (await KrAiTransferNoticeSvc.get()).published;
  }

  static async saveDraft(en: unknown, ko: unknown, revision: unknown, actorId?: string) {
    checkText(en, ko);
    return prisma.$transaction(async (tx) => {
      const row = await lockNotice(tx);
      checkRevision(row.revision, revision);
      await tx.krAiTransferNotice.update({
        where: { tenantCode: "KR" },
        data: { draftEn: en, draftKo: ko as string, revision: { increment: 1 } },
      });
      if (actorId) await tx.securityAuditEvent.create({
        data: { action: "admin.kr_ai_transfer_notice.draft_updated", actorId, tenantCode: "KR", adminTenantCode: "KR", targetType: "tenant", targetId: "KR", payload: { revision: row.revision + 1 } },
      });
      return state(tx);
    });
  }

  static async publish(revision: unknown, actorId: string, legacyImport = false) {
    return prisma.$transaction(async (tx) => {
      const row = await lockNotice(tx);
      checkRevision(row.revision, revision);
      if (!row.draftEn.trim() || !row.draftKo.trim()) throw new HttpError("Both translations are required.", 400);
      const previous = row.currentVersion
        ? await tx.krAiTransferNoticeVersion.findUnique({ where: { version: row.currentVersion } })
        : null;
      if (previous?.en === row.draftEn && previous.ko === row.draftKo) {
        throw new HttpError("The draft matches the published notice.", 400);
      }
      if (legacyImport && (row.currentVersion || process.env.KR_PUBLISHED_AI_TRANSFER_VERSION !== LEGACY_KR_TRANSFER_VERSION)) {
        throw new HttpError("The legacy notice cannot be imported in this environment.", 409);
      }
      if (!legacyImport && !row.currentVersion && process.env.KR_PUBLISHED_AI_TRANSFER_VERSION === LEGACY_KR_TRANSFER_VERSION) {
        throw new HttpError("Import the existing notice before publishing a new version.", 409, "NOTICE_IMPORT_REQUIRED");
      }
      if (legacyImport) {
        const hash = (text: string) => createHash("sha256").update(text.trim(), "utf8").digest("hex");
        if (hash(row.draftEn) !== "c3dd5b05948bd41b170da2081d8b9a37d89b973d999c4385582e2e49646b73a8" ||
            hash(row.draftKo) !== "ac45b4eb7db42faa5844a9dc879aece24ec85f18d5dbd22cd0e6ed596b0b947f") {
          throw new HttpError("The draft does not match the previously published notice.", 400, "NOTICE_IMPORT_MISMATCH");
        }
      }
      const version = legacyImport ? LEGACY_KR_TRANSFER_VERSION : `kr-ai-transfer-${randomUUID()}`;
      await tx.krAiTransferNoticeVersion.create({
        data: { version, tenantCode: "KR", en: row.draftEn, ko: row.draftKo, publishedById: actorId },
      });
      await tx.krAiTransferNotice.update({
        where: { tenantCode: "KR" },
        data: { currentVersion: version, revision: { increment: 1 } },
      });
      await tx.securityAuditEvent.create({
        data: { action: "admin.kr_ai_transfer_notice.published", actorId, tenantCode: "KR", adminTenantCode: "KR", targetType: "tenant", targetId: "KR", payload: { version, legacyImport } },
      });
      return state(tx);
    });
  }

  /** Serializes a grant with publication so consent records the notice actually shown. */
  static async setConsent(tx: Transaction, userId: string, granted: boolean, source: string, displayedVersion?: string) {
    const row = await lockNotice(tx);
    const version = row.currentVersion ?? (process.env.KR_PUBLISHED_AI_TRANSFER_VERSION === LEGACY_KR_TRANSFER_VERSION ? LEGACY_KR_TRANSFER_VERSION : null);
    if (granted && !version) throw new HttpError("The Korean AI transfer notice is awaiting publication.", 409, "NOTICE_UNPUBLISHED");
    if (granted && (displayedVersion ?? LEGACY_KR_TRANSFER_VERSION) !== version) {
      throw new HttpError("The notice has changed. Please review it again.", 409, "NOTICE_CHANGED");
    }
    const now = new Date();
    return tx.consent.upsert({
      where: { userId_purpose: { userId, purpose: "OVERSEAS_TRANSFER_AI" } },
      create: { userId, purpose: "OVERSEAS_TRANSFER_AI", version: version ?? LEGACY_KR_TRANSFER_VERSION, source, grantedAt: now, withdrawnAt: granted ? null : now },
      update: granted ? { version: version!, source, grantedAt: now, withdrawnAt: null } : { withdrawnAt: now, source },
    });
  }
}
