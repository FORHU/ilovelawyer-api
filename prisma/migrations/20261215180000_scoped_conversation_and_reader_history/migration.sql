ALTER TABLE "ClientConversationTurn" ADD COLUMN "filingScope" JSONB,
    ADD COLUMN "filedDraft" TEXT;

CREATE TABLE "CaseClientIntakeRevision" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "caseId" TEXT NOT NULL REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "generatedAt" TIMESTAMP(3) NOT NULL,
    "fingerprint" TEXT,
    "data" JSONB NOT NULL,
    CONSTRAINT "CaseClientIntakeRevision_caseId_generatedAt_key" UNIQUE ("caseId", "generatedAt")
);
