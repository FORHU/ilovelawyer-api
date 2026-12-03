ALTER TABLE "ClientEvidenceReference" ADD COLUMN "attachedAt" TIMESTAMP(3);
UPDATE "ClientEvidenceReference" SET "attachedAt" = "updatedAt" WHERE "documentId" IS NOT NULL;
