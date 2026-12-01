CREATE TABLE "DocumentUploadGrant" (
  "key" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "caseId" TEXT, "consultationId" TEXT,
  "filename" TEXT NOT NULL, "contentType" TEXT NOT NULL, "fileSize" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL
);
CREATE INDEX "DocumentUploadGrant_expiresAt_idx" ON "DocumentUploadGrant" ("expiresAt");
-- Detect pre-existing shared keys at rollout. Never automatically discard or reassign client files.
CREATE UNIQUE INDEX "File_s3Key_key" ON "File" ("s3Key");
UPDATE "File" SET "deletedAt"=CURRENT_TIMESTAMP WHERE "fileStatus"='FOR_DELETION' AND "deletedAt" IS NULL;
