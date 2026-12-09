ALTER TABLE "Document" ADD COLUMN "extractionRevision" TEXT;

ALTER TABLE "CaseChangeSummary" ADD COLUMN "refreshOutcome" JSONB;

ALTER TABLE "AiGenerationJob"
  ADD COLUMN "refreshProgress" JSONB,
  ADD COLUMN "refreshWorkerId" TEXT,
  ADD COLUMN "refreshOutcome" JSONB;
