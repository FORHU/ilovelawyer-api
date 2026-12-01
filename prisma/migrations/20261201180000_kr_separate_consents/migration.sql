ALTER TYPE "ConsentPurpose" ADD VALUE IF NOT EXISTS 'OVERSEAS_TRANSFER_AI';
ALTER TABLE "ClientRequest" ADD COLUMN "conflictNames" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
CREATE TABLE "KrRequestConsent" (
  "requestId" TEXT NOT NULL REFERENCES "ClientRequest"("id") ON DELETE CASCADE,
  "lawyerId" TEXT NOT NULL,
  "purpose" TEXT NOT NULL,
  "version" TEXT NOT NULL,
  "acceptedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY ("requestId", "lawyerId", "purpose")
);
