ALTER TABLE "Party" ADD COLUMN "intakeToolDraft" BOOLEAN;
ALTER TABLE "Party" ALTER COLUMN "intakeToolDraft" SET DEFAULT false;

-- Only changes to a confirmed or historical party advance a client's correction revision.
CREATE OR REPLACE FUNCTION stamp_case_parties_revision() RETURNS TRIGGER AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(NEW."caseId", NEW.name, NEW.designation, NEW."intakeToolDraft")
      IS NOT DISTINCT FROM ROW(OLD."caseId", OLD.name, OLD.designation, OLD."intakeToolDraft") THEN RETURN NULL; END IF;
  IF TG_OP <> 'DELETE' AND NEW."intakeToolDraft" IS NOT TRUE THEN
    UPDATE "Case" SET "clientPartiesUpdatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = NEW."caseId";
  END IF;
  IF TG_OP <> 'INSERT' AND OLD."intakeToolDraft" IS NOT TRUE THEN
    IF TG_OP = 'DELETE' OR NEW."caseId" <> OLD."caseId" OR NEW."intakeToolDraft" IS TRUE THEN
      UPDATE "Case" SET "clientPartiesUpdatedAt" = clock_timestamp() AT TIME ZONE 'UTC' WHERE id = OLD."caseId";
    END IF;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER case_parties_revision ON "Party";
CREATE TRIGGER case_parties_revision AFTER INSERT OR DELETE OR UPDATE OF "caseId",name,designation,"intakeToolDraft" ON "Party"
FOR EACH ROW EXECUTE FUNCTION stamp_case_parties_revision();

CREATE TABLE "ClientConversation" (
    "id" TEXT PRIMARY KEY,
    "userId" TEXT NOT NULL REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "organizationId" TEXT NOT NULL REFERENCES "Organization"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "caseId" TEXT REFERENCES "Case"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "title" TEXT, "revision" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL
);
CREATE UNIQUE INDEX "ClientConversation_caseId_key" ON "ClientConversation"("caseId");
CREATE INDEX "ClientConversation_userId_organizationId_updatedAt_idx" ON "ClientConversation"("userId","organizationId","updatedAt");
CREATE TABLE "ClientConversationTurn" (
    "id" TEXT PRIMARY KEY, "conversationId" TEXT NOT NULL REFERENCES "ClientConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "replyId" TEXT NOT NULL, "text" TEXT NOT NULL, "reply" TEXT NOT NULL, "draft" TEXT,
    "suggestions" TEXT[] DEFAULT ARRAY[]::TEXT[], "documentIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "filing" TEXT NOT NULL, "filedCaseId" TEXT REFERENCES "Case"("id") ON DELETE SET NULL ON UPDATE CASCADE,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "ClientConversationTurn_replyId_key" ON "ClientConversationTurn"("replyId");
CREATE INDEX "ClientConversationTurn_conversationId_createdAt_idx" ON "ClientConversationTurn"("conversationId","createdAt");
CREATE TABLE "ClientConversationUpload" (
    "key" TEXT PRIMARY KEY, "conversationId" TEXT NOT NULL REFERENCES "ClientConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE,
    "documentId" TEXT REFERENCES "Document"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE UNIQUE INDEX "ClientConversationUpload_documentId_key" ON "ClientConversationUpload"("documentId");
CREATE INDEX "ClientConversationUpload_conversationId_idx" ON "ClientConversationUpload"("conversationId");
