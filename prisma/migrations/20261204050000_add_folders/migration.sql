-- Real, nested folders for case and consultation documents (folder upload plan, phase 1).
-- Until now a "folder" was only Document.category. This adds Folder + Document.folderId and
-- backfills one top-level AI folder per distinct category, so every folder the app shows today
-- exists as a row. Document.category is left untouched: it stays the AI's label.

BEGIN;

-- CreateEnum
CREATE TYPE "FolderOrigin" AS ENUM ('AI', 'USER', 'UPLOAD');

-- CreateTable
CREATE TABLE "Folder" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "origin" "FolderOrigin" NOT NULL DEFAULT 'USER',
    "parentId" TEXT,
    "caseId" TEXT,
    "consultationId" TEXT,
    "createdById" TEXT NOT NULL,
    "status" "DocumentStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Folder_pkey" PRIMARY KEY ("id"),
    -- A folder belongs to exactly one case or one consultation.
    CONSTRAINT "Folder_one_owner_check" CHECK (("caseId" IS NULL) <> ("consultationId" IS NULL)),
    CONSTRAINT "Folder_name_check" CHECK (char_length(btrim("name")) BETWEEN 1 AND 255)
);

-- AlterTable
ALTER TABLE "Document" ADD COLUMN "folderId" TEXT;

-- CreateIndex
CREATE INDEX "Folder_caseId_parentId_idx" ON "Folder"("caseId", "parentId");
CREATE INDEX "Folder_consultationId_parentId_idx" ON "Folder"("consultationId", "parentId");
CREATE INDEX "Folder_parentId_idx" ON "Folder"("parentId");
CREATE INDEX "Document_folderId_idx" ON "Document"("folderId");

-- One AI folder per category, per case or consultation (names match case-insensitively).
-- USER and UPLOAD folders may share any name, like Drive. FolderSvc.fileByCategory's
-- INSERT ... ON CONFLICT relies on these.
CREATE UNIQUE INDEX "Folder_ai_case_name_key" ON "Folder"("caseId", lower("name"))
  WHERE "origin" = 'AI' AND "parentId" IS NULL AND "caseId" IS NOT NULL;
CREATE UNIQUE INDEX "Folder_ai_consultation_name_key" ON "Folder"("consultationId", lower("name"))
  WHERE "origin" = 'AI' AND "parentId" IS NULL AND "consultationId" IS NOT NULL;

-- AddForeignKey
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "Folder"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Folder" ADD CONSTRAINT "Folder_consultationId_fkey" FOREIGN KEY ("consultationId") REFERENCES "Consultation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "Document" ADD CONSTRAINT "Document_folderId_fkey" FOREIGN KEY ("folderId") REFERENCES "Folder"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Backfill: hold off concurrent category writes while the folders are built from them.
LOCK TABLE "Document" IN SHARE ROW EXCLUSIVE MODE;

-- Case documents: one AI folder per (case, category). The spelling kept is the earliest
-- document's, as the app shows today.
INSERT INTO "Folder" ("id", "name", "origin", "caseId", "createdById", "updatedAt")
SELECT gen_random_uuid()::text, x.name, 'AI', x."caseId", x."createdById", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (d."caseId", lower(btrim(d.category)))
    d."caseId", btrim(d.category) AS name, COALESCE(c."userId", d."userId") AS "createdById"
  FROM "Document" d
  JOIN "Case" c ON c.id = d."caseId"
  WHERE char_length(btrim(COALESCE(d.category, ''))) BETWEEN 1 AND 255
  ORDER BY d."caseId", lower(btrim(d.category)), d."createdAt"
) x;

-- Consultation documents with no case: one AI folder per (consultation, category).
INSERT INTO "Folder" ("id", "name", "origin", "consultationId", "createdById", "updatedAt")
SELECT gen_random_uuid()::text, x.name, 'AI', x."consultationId", x."createdById", CURRENT_TIMESTAMP
FROM (
  SELECT DISTINCT ON (d."consultationId", lower(btrim(d.category)))
    d."consultationId", btrim(d.category) AS name, d."userId" AS "createdById"
  FROM "Document" d
  JOIN "Consultation" co ON co.id = d."consultationId"
  WHERE d."caseId" IS NULL
    AND char_length(btrim(COALESCE(d.category, ''))) BETWEEN 1 AND 255
  ORDER BY d."consultationId", lower(btrim(d.category)), d."createdAt"
) x;

UPDATE "Document" d SET "folderId" = f.id
FROM "Folder" f
WHERE f.origin = 'AI' AND f."parentId" IS NULL
  AND f."caseId" = d."caseId"
  AND lower(f.name) = lower(btrim(d.category))
  AND d."folderId" IS NULL;

UPDATE "Document" d SET "folderId" = f.id
FROM "Folder" f
WHERE f.origin = 'AI' AND f."parentId" IS NULL
  AND d."caseId" IS NULL
  AND f."consultationId" = d."consultationId"
  AND lower(f.name) = lower(btrim(d.category))
  AND d."folderId" IS NULL;

COMMIT;
