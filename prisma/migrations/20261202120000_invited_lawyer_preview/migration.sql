-- AlterTable
ALTER TABLE "CaseLawyerInvite" ADD COLUMN     "previewCaseId" TEXT,
ADD COLUMN     "previewEmail" TEXT,
ADD COLUMN     "previewUserId" TEXT;

-- AlterTable
ALTER TABLE "User" ADD COLUMN     "previewOnly" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Case" ADD COLUMN     "previewAnalysisCount" INTEGER NOT NULL DEFAULT 0;

-- CreateIndex
CREATE INDEX "ClientRequestClaim_lawyerCaseId_idx" ON "ClientRequestClaim"("lawyerCaseId");
