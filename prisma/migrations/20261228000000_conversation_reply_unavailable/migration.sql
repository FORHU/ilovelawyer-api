-- A turn whose reply couldn't be written holds the short "recorded" note, which is never copied into a case (#926).
ALTER TABLE "ClientConversationTurn" ADD COLUMN "replyUnavailable" BOOLEAN NOT NULL DEFAULT false;
