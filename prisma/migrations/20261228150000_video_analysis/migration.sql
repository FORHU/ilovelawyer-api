-- Video analysis on gpt-6.3-astra (VideoAnalysisSvc).

-- CreateEnum
CREATE TYPE "VideoAnalysisStatus" AS ENUM ('PENDING', 'RUNNING', 'RETRY_WAIT', 'DEAD_LETTER', 'DONE');

-- AlterTable
ALTER TABLE "Organization" ADD COLUMN "videoMonthlyCapUsd" DOUBLE PRECISION;

-- AlterTable: a bad-output retry is recorded but not charged to the user.
ALTER TABLE "LlmUsage" ADD COLUMN "chargedToUser" BOOLEAN NOT NULL DEFAULT true;

-- AlterTable: seconds of video a call read, for a model billed by them (TwelveLabs Pegasus on
-- Bedrock, the video analysis backup's sound notes). Null for every other call.
ALTER TABLE "LlmUsage" ADD COLUMN "videoSeconds" DOUBLE PRECISION;

-- AlterTable: one video analysis call's row, recorded once however often its answer comes back.
ALTER TABLE "LlmUsage" ADD COLUMN "videoCallKey" TEXT;
CREATE UNIQUE INDEX "LlmUsage_videoCallKey_key" ON "LlmUsage"("videoCallKey");

-- CreateTable
CREATE TABLE "VideoAnalysisJob" (
    "id" TEXT NOT NULL,
    "documentId" TEXT NOT NULL,
    "status" "VideoAnalysisStatus" NOT NULL DEFAULT 'PENDING',
    "holdReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "model" TEXT NOT NULL DEFAULT 'gpt-6.3-astra',
    "sourceEtag" TEXT,
    "durationSec" DOUBLE PRECISION,
    "hasAudio" BOOLEAN,
    "videoHeight" INTEGER,
    "estimatedCostUsd" DOUBLE PRECISION,
    "segmentCount" INTEGER NOT NULL DEFAULT 0,
    "segmentsDone" INTEGER NOT NULL DEFAULT 0,
    "tokensIn" INTEGER NOT NULL DEFAULT 0,
    "tokensOut" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "analysisText" TEXT,
    "timedTranscript" TEXT,
    "prefixChunkCount" INTEGER NOT NULL DEFAULT 0,
    "lockedBy" TEXT,
    "lockedUntil" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "VideoAnalysisJob_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "VideoAnalysisSegment" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "segmentIndex" INTEGER NOT NULL,
    "startSec" DOUBLE PRECISION NOT NULL,
    "endSec" DOUBLE PRECISION NOT NULL,
    "s3Key" TEXT NOT NULL,
    "cutReady" BOOLEAN NOT NULL DEFAULT false,
    "cutAttempts" INTEGER NOT NULL DEFAULT 0,
    "frameCount" INTEGER NOT NULL DEFAULT 0,
    "frameFirstIndex" INTEGER NOT NULL DEFAULT 0,
    "timeline" TEXT,
    "provider" TEXT,
    "hasSoundNotes" BOOLEAN,
    "soundNotes" TEXT,
    "tokensIn" INTEGER NOT NULL DEFAULT 0,
    "tokensOut" INTEGER NOT NULL DEFAULT 0,
    "costUsd" DOUBLE PRECISION NOT NULL DEFAULT 0,
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "VideoAnalysisSegment_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "VideoAnalysisJob_documentId_key" ON "VideoAnalysisJob"("documentId");

-- CreateIndex
CREATE INDEX "VideoAnalysisJob_status_nextAttemptAt_idx" ON "VideoAnalysisJob"("status", "nextAttemptAt");

-- CreateIndex
CREATE UNIQUE INDEX "VideoAnalysisSegment_jobId_segmentIndex_key" ON "VideoAnalysisSegment"("jobId", "segmentIndex");

-- AddForeignKey
ALTER TABLE "VideoAnalysisJob" ADD CONSTRAINT "VideoAnalysisJob_documentId_fkey" FOREIGN KEY ("documentId") REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VideoAnalysisSegment" ADD CONSTRAINT "VideoAnalysisSegment_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "VideoAnalysisJob"("id") ON DELETE CASCADE ON UPDATE CASCADE;
