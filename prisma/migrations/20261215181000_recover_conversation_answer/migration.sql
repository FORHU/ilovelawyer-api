ALTER TABLE "ClientConversationTurn"
  ADD COLUMN "replyNeedsRetry" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "replyLanguage" TEXT,
  ADD COLUMN "appliedReceipt" TEXT;
