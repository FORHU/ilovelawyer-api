-- Storage quota (folder upload plan, phase 2). A lawyer's total stored bytes become the only limit
-- on their uploads through the new /api/lawyer/uploads endpoints.

-- Files can pass 2 GB (Int's ceiling). DOUBLE PRECISION holds whole byte counts exactly up to
-- 2^53 and maps to a plain number in Prisma, unlike BIGINT. The cast is exact for every Int.
ALTER TABLE "Document" ALTER COLUMN "fileSize" TYPE DOUBLE PRECISION;
ALTER TABLE "DocumentUploadGrant" ALTER COLUMN "fileSize" TYPE DOUBLE PRECISION;

-- Grants from the lawyer upload endpoints reserve quota until confirmed or expired.
ALTER TABLE "DocumentUploadGrant" ADD COLUMN "quotaReserved" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "DocumentUploadGrant" ADD COLUMN "folderId" TEXT;
CREATE INDEX "DocumentUploadGrant_userId_expiresAt_idx" ON "DocumentUploadGrant"("userId", "expiresAt");

-- Per-tier limit. Decided 2026-12-04: Standard 15 GB, Pro 100 GB, Max 1 TB. Any other lawyer tier
-- starts at Standard's 15 GB; admins change it per tier.
ALTER TABLE "PaymentPlan" ADD COLUMN "storageLimitBytes" DOUBLE PRECISION;
UPDATE "PaymentPlan" SET "storageLimitBytes" = CASE "code"
    WHEN 'pro' THEN 100 * 1024::double precision ^ 3
    WHEN 'max' THEN 1024::double precision ^ 4
    ELSE 15 * 1024::double precision ^ 3
  END
WHERE "planType" = 'B2B_SUBSCRIPTION';
