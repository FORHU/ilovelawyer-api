CREATE TABLE "EngagementEvidenceShare" (
    "id" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "revisionId" TEXT NOT NULL,
    "sourceFileId" TEXT,
    "storageVersionId" TEXT NOT NULL,
    "filename" TEXT NOT NULL,
    "contentType" TEXT NOT NULL,
    "evidenceDate" TEXT,
    "idempotencyKey" TEXT NOT NULL,
    "inputDigest" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EngagementEvidenceShare_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "EngagementEvidenceShare_messageId_key" ON "EngagementEvidenceShare"("messageId");
CREATE UNIQUE INDEX "EngagementEvidenceShare_requestId_senderId_idempotencyKey_key" ON "EngagementEvidenceShare"("requestId", "senderId", "idempotencyKey");
CREATE INDEX "EngagementEvidenceShare_requestId_createdAt_id_idx" ON "EngagementEvidenceShare"("requestId", "createdAt", "id");
CREATE INDEX "EngagementEvidenceShare_sourceFileId_idx" ON "EngagementEvidenceShare"("sourceFileId");
ALTER TABLE "EngagementEvidenceShare" ADD CONSTRAINT "EngagementEvidenceShare_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "EngagementMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "EngagementEvidenceShare" ADD CONSTRAINT "EngagementEvidenceShare_sourceFileId_fkey" FOREIGN KEY ("sourceFileId") REFERENCES "File"("id") ON DELETE SET NULL ON UPDATE CASCADE;
