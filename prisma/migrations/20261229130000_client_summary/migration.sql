-- The case summary in the client's own words (client-summary.ts), kept beside the AI's.

-- AlterTable
ALTER TABLE "CaseClientIntake" ADD COLUMN "clientSummary" TEXT, ADD COLUMN "clientSummaryAt" TIMESTAMP(3);
