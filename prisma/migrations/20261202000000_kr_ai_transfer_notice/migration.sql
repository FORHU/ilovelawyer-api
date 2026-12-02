CREATE TABLE "KrAiTransferNotice" (
    "tenantCode" TEXT NOT NULL,
    "draftEn" TEXT NOT NULL DEFAULT '',
    "draftKo" TEXT NOT NULL DEFAULT '',
    "revision" INTEGER NOT NULL DEFAULT 0,
    "currentVersion" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "KrAiTransferNotice_pkey" PRIMARY KEY ("tenantCode")
);

CREATE TABLE "KrAiTransferNoticeVersion" (
    "version" TEXT NOT NULL,
    "tenantCode" TEXT NOT NULL,
    "en" TEXT NOT NULL,
    "ko" TEXT NOT NULL,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "KrAiTransferNoticeVersion_pkey" PRIMARY KEY ("version")
);

CREATE INDEX "KrAiTransferNoticeVersion_tenantCode_publishedAt_idx"
    ON "KrAiTransferNoticeVersion"("tenantCode", "publishedAt");

INSERT INTO "KrAiTransferNotice" ("tenantCode", "updatedAt") VALUES ('KR', CURRENT_TIMESTAMP);
