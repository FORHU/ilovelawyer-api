ALTER TABLE "ClientConversationTurn"
  ADD COLUMN "draftNeedsRetry" BOOLEAN NOT NULL DEFAULT false;
