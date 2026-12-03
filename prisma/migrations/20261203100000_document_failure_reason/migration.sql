-- CreateEnum
CREATE TYPE "DocumentFailureReason" AS ENUM ('CORRUPTED', 'UNSUPPORTED', 'PROCESSING_FAILED');

-- AlterTable
ALTER TABLE "Document" ADD COLUMN "failureReason" "DocumentFailureReason";
