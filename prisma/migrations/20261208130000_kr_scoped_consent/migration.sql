-- AlterTable
ALTER TABLE "ClientRequest" ADD COLUMN     "currentGenerationId" TEXT;

-- CreateTable
CREATE TABLE "KrConsentGeneration" (
    "id" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "workspaceId" TEXT NOT NULL,
    "tenant" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "lawyerId" TEXT NOT NULL,
    "consentVersion" TEXT NOT NULL,
    "sharingVersion" TEXT NOT NULL,
    "scopeDigest" TEXT NOT NULL,
    "summaryVersion" TEXT NOT NULL,
    "snapshot" TEXT NOT NULL,
    "renewalDigest" TEXT,
    "staleAt" TIMESTAMP(3),
    "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KrConsentGeneration_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KrGenerationReceipt" (
    "generationId" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "version" TEXT NOT NULL,

    CONSTRAINT "KrGenerationReceipt_pkey" PRIMARY KEY ("generationId","purpose")
);

-- CreateTable
CREATE TABLE "KrConsentIntent" (
    "workspaceId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "digest" TEXT NOT NULL,
    "requestId" TEXT NOT NULL,

    CONSTRAINT "KrConsentIntent_pkey" PRIMARY KEY ("workspaceId","clientId","key")
);

-- CreateIndex
CREATE INDEX "KrConsentGeneration_requestId_idx" ON "KrConsentGeneration"("requestId");

-- CreateIndex
CREATE UNIQUE INDEX "KrConsentIntent_requestId_key" ON "KrConsentIntent"("requestId");

-- AddForeignKey
ALTER TABLE "KrConsentGeneration" ADD CONSTRAINT "KrConsentGeneration_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ClientRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KrGenerationReceipt" ADD CONSTRAINT "KrGenerationReceipt_generationId_fkey" FOREIGN KEY ("generationId") REFERENCES "KrConsentGeneration"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KrConsentIntent" ADD CONSTRAINT "KrConsentIntent_requestId_fkey" FOREIGN KEY ("requestId") REFERENCES "ClientRequest"("id") ON DELETE CASCADE ON UPDATE CASCADE;
