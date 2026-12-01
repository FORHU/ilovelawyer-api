ALTER TABLE "PaymentPlan" ADD COLUMN "defaultAiModel" TEXT;
ALTER TABLE "LlmUsage" ADD COLUMN "tierActionId" TEXT, ADD COLUMN "tierPlanId" TEXT, ADD COLUMN "tierCallId" TEXT;
CREATE UNIQUE INDEX "LlmUsage_tierCallId_key" ON "LlmUsage" ("tierCallId");
CREATE TABLE "TierModelAction" (
  "id" TEXT PRIMARY KEY, "userId" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "tenant" TEXT NOT NULL,
  "planId" TEXT NOT NULL, "model" TEXT NOT NULL, "feature" TEXT NOT NULL, "caseId" TEXT,
  "consultationId" TEXT, "organizationId" TEXT, "periodStart" TIMESTAMP(3),
  "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "expiresAt" TIMESTAMP(3) NOT NULL,
  "closedAt" TIMESTAMP(3), "budgetMicros" INTEGER NOT NULL CHECK ("budgetMicros" > 0)
);
CREATE INDEX "TierModelAction_userId_closedAt_expiresAt_idx" ON "TierModelAction" ("userId","closedAt","expiresAt");
CREATE TABLE "TierModelCall" (
  "id" TEXT PRIMARY KEY, "actionId" TEXT NOT NULL REFERENCES "TierModelAction"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
  "model" TEXT NOT NULL, "inputBound" INTEGER NOT NULL, "outputBound" INTEGER NOT NULL,
  "inputRate" DOUBLE PRECISION NOT NULL, "cachedInputRate" DOUBLE PRECISION NOT NULL, "outputRate" DOUBLE PRECISION NOT NULL,
  "reservedMicros" INTEGER NOT NULL, "settledMicros" INTEGER, "providerCostMicros" INTEGER
);
CREATE INDEX "TierModelCall_actionId_idx" ON "TierModelCall" ("actionId");
