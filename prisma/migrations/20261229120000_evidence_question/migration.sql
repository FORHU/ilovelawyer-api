-- The AI's question about a file the client is adding, with tap answers (evidence-question.service.ts).

-- AlterTable: on the waiting upload, and when it was claimed for the AI call.
ALTER TABLE "DocumentUploadGrant" ADD COLUMN "pendingQuestion" TEXT, ADD COLUMN "questionStartedAt" TIMESTAMP(3);

-- AlterTable: moved onto the document when the client adds it, beside the note.
ALTER TABLE "Document" ADD COLUMN "evidenceQuestion" TEXT;
