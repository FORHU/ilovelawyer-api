-- CreateEnum
CREATE TYPE "EngagementEvidenceProcessingState" AS ENUM ('PENDING', 'PROCESSING', 'READY', 'FAILED');

-- AlterTable
ALTER TABLE "EngagementEvidenceShare" ADD COLUMN     "grantId" TEXT;

-- AlterTable
ALTER TABLE "CaseOutlook" ADD COLUMN     "sharedSourceTracked" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "EngagementEvidenceGrant" (
    "id" TEXT NOT NULL,
    "activeKey" TEXT,
    "tenantCode" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "claimId" TEXT NOT NULL,
    "matterId" TEXT NOT NULL,
    "senderId" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "organizationId" TEXT,
    "revisionId" TEXT NOT NULL,
    "storageVersionId" TEXT NOT NULL,
    "withdrawnAt" TIMESTAMP(3),
    "processingState" "EngagementEvidenceProcessingState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "leaseUntil" TIMESTAMP(3),
    "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "extractedText" TEXT,

    CONSTRAINT "EngagementEvidenceGrant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "CaseOutlookEvidenceGrant" (
    "outlookId" TEXT NOT NULL,
    "grantId" TEXT NOT NULL,

    CONSTRAINT "CaseOutlookEvidenceGrant_pkey" PRIMARY KEY ("outlookId","grantId")
);

-- CreateIndex
CREATE UNIQUE INDEX "EngagementEvidenceGrant_activeKey_key" ON "EngagementEvidenceGrant"("activeKey");

-- CreateIndex
CREATE INDEX "EngagementEvidenceGrant_matterId_recipientId_idx" ON "EngagementEvidenceGrant"("matterId", "recipientId");

-- CreateIndex
CREATE INDEX "EngagementEvidenceGrant_processingState_nextAttemptAt_idx" ON "EngagementEvidenceGrant"("processingState", "nextAttemptAt");

-- CreateIndex
CREATE INDEX "CaseOutlookEvidenceGrant_grantId_idx" ON "CaseOutlookEvidenceGrant"("grantId");

-- CreateIndex
CREATE INDEX "EngagementEvidenceShare_grantId_idx" ON "EngagementEvidenceShare"("grantId");

-- AddForeignKey
ALTER TABLE "EngagementEvidenceShare" ADD CONSTRAINT "EngagementEvidenceShare_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "EngagementEvidenceGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseOutlookEvidenceGrant" ADD CONSTRAINT "CaseOutlookEvidenceGrant_outlookId_fkey" FOREIGN KEY ("outlookId") REFERENCES "CaseOutlook"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "CaseOutlookEvidenceGrant" ADD CONSTRAINT "CaseOutlookEvidenceGrant_grantId_fkey" FOREIGN KEY ("grantId") REFERENCES "EngagementEvidenceGrant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
