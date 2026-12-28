-- PH ID numbers hidden before text goes to an AI model (PH lawyer features plan, feature 13).

-- A firm's AI settings: PH ID masking is on with no row.
CREATE TABLE "OrganizationAiSettings" (
    "organizationId" TEXT NOT NULL,
    "maskPhIds" BOOLEAN NOT NULL DEFAULT true,
    "updatedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OrganizationAiSettings_pkey" PRIMARY KEY ("organizationId")
);
ALTER TABLE "OrganizationAiSettings" ADD CONSTRAINT "OrganizationAiSettings_organizationId_fkey" FOREIGN KEY ("organizationId") REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- How many numbers of each kind were hidden from an AI call. Counts only, never the values.
CREATE TABLE "AiRedactionCount" (
    "id" TEXT NOT NULL,
    "caseId" TEXT,
    "consultationId" TEXT,
    "messageId" TEXT,
    "documentId" TEXT,
    "userId" TEXT NOT NULL,
    "feature" TEXT NOT NULL,
    "counts" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiRedactionCount_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "AiRedactionCount_caseId_idx" ON "AiRedactionCount"("caseId");
CREATE INDEX "AiRedactionCount_consultationId_idx" ON "AiRedactionCount"("consultationId");
CREATE INDEX "AiRedactionCount_messageId_idx" ON "AiRedactionCount"("messageId");
CREATE INDEX "AiRedactionCount_userId_idx" ON "AiRedactionCount"("userId");
ALTER TABLE "AiRedactionCount" ADD CONSTRAINT "AiRedactionCount_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "AiRedactionCount" ADD CONSTRAINT "AiRedactionCount_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE;
