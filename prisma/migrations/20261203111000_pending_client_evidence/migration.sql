ALTER TABLE "DocumentUploadGrant"
  ADD COLUMN "evidenceDraftId" TEXT,
  ADD COLUMN "evidenceSource" TEXT,
  ADD COLUMN "evidenceSuggestionId" TEXT,
  ADD COLUMN "uploadedAt" TIMESTAMP(3),
  ADD COLUMN "cancelledAt" TIMESTAMP(3);
CREATE UNIQUE INDEX "DocumentUploadGrant_evidenceDraftId_key" ON "DocumentUploadGrant"("evidenceDraftId");
ALTER TABLE "Document"
  ADD COLUMN "evidenceDraftId" TEXT,
  ADD COLUMN "evidenceSuggestionId" TEXT,
  ADD COLUMN "evidenceSource" TEXT;
CREATE UNIQUE INDEX "Document_evidenceDraftId_key" ON "Document"("evidenceDraftId");
