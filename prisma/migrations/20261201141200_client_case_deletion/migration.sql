ALTER TABLE "Case" ADD COLUMN "clientPurgeAt" TIMESTAMP(3), ADD COLUMN "clientPurgeStarted" BOOLEAN NOT NULL DEFAULT false, ADD COLUMN "deletionNotify" JSONB;
CREATE INDEX "Case_clientPurgeAt_idx" ON "Case"("clientPurgeAt");
