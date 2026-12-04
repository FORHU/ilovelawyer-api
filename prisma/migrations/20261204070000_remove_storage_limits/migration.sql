-- No storage limits (decided 2026-12-04): uploads are not limited by size, per lawyer or per plan.
-- Drops what 20261204060000_storage_quota added for the quota: each tier's storage limit and the
-- upload grants' quota reservation flag. Document.fileSize stays DOUBLE PRECISION (files can pass
-- 2 GB) and DocumentUploadGrant.folderId stays (uploads into folders).
ALTER TABLE "PaymentPlan" DROP COLUMN "storageLimitBytes";
ALTER TABLE "DocumentUploadGrant" DROP COLUMN "quotaReserved";
