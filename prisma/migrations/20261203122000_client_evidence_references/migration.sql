CREATE TABLE "ClientEvidenceReference" (
  "id" TEXT NOT NULL,
  "caseId" TEXT NOT NULL,
  "label" TEXT NOT NULL,
  "heldBy" TEXT,
  "note" TEXT,
  "documentId" TEXT,
  "revision" INTEGER NOT NULL DEFAULT 1,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ClientEvidenceReference_pkey" PRIMARY KEY ("caseId", "id"),
  CONSTRAINT "ClientEvidenceReference_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "ClientEvidenceReference_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE SET NULL ON UPDATE CASCADE
);
CREATE INDEX "ClientEvidenceReference_documentId_idx" ON "ClientEvidenceReference"("documentId");
