CREATE TABLE "ApprovedHandoff" (
  "caseId" TEXT PRIMARY KEY REFERENCES "Case"("id") ON DELETE CASCADE,
  "capturedAt" TIMESTAMP(3) NOT NULL,
  "context" TEXT NOT NULL
);
CREATE TABLE "ApprovedHandoffTransfer" (
  "id" TEXT PRIMARY KEY,
  "caseId" TEXT NOT NULL REFERENCES "ApprovedHandoff"("caseId") ON DELETE CASCADE,
  "sourceFileId" TEXT REFERENCES "File"("id") ON DELETE RESTRICT,
  "destinationId" TEXT NOT NULL UNIQUE,
  "status" TEXT NOT NULL,
  "metadata" TEXT NOT NULL
);
CREATE INDEX "ApprovedHandoffTransfer_caseId_status_idx" ON "ApprovedHandoffTransfer"("caseId", "status");
CREATE INDEX "ApprovedHandoffTransfer_sourceFileId_idx" ON "ApprovedHandoffTransfer"("sourceFileId");
