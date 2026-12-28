-- A generated draft keeps its text, its rendered format and the drafting template it came from
-- (PH lawyer features plan, task 11.3). Null on drafts saved before this.
ALTER TABLE "MessageGeneratedDocument" ADD COLUMN "content" TEXT;
ALTER TABLE "MessageGeneratedDocument" ADD COLUMN "format" TEXT;
ALTER TABLE "MessageGeneratedDocument" ADD COLUMN "templateKey" TEXT;
