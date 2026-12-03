ALTER TABLE "Document"
  ADD COLUMN "noteSuggestion" TEXT,
  ADD COLUMN "noteDisposition" TEXT CHECK ("noteDisposition" IN ('ACCEPTED','EDITED','DECLINED','MANUAL')),
  ADD COLUMN "noteSuggestionDecision" TEXT CHECK ("noteSuggestionDecision" IN ('ACCEPTED','EDITED','DECLINED')),
  ADD COLUMN "noteRevision" INTEGER NOT NULL DEFAULT 0;
