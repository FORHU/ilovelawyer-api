-- DropForeignKey
ALTER TABLE "ApprovedHandoff" DROP CONSTRAINT "ApprovedHandoff_caseId_fkey";

-- DropForeignKey
ALTER TABLE "ApprovedHandoffTransfer" DROP CONSTRAINT "ApprovedHandoffTransfer_caseId_fkey";

-- DropForeignKey
ALTER TABLE "ApprovedHandoffTransfer" DROP CONSTRAINT "ApprovedHandoffTransfer_sourceFileId_fkey";

-- AddForeignKey
ALTER TABLE "ApprovedHandoff" ADD CONSTRAINT "ApprovedHandoff_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedHandoffTransfer" ADD CONSTRAINT "ApprovedHandoffTransfer_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ApprovedHandoff"("caseId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovedHandoffTransfer" ADD CONSTRAINT "ApprovedHandoffTransfer_sourceFileId_fkey" FOREIGN KEY ("sourceFileId") REFERENCES "File"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
