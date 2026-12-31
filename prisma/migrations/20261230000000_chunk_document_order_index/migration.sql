-- Chunk reads filter by document and order or page by chunkIndex (CaseDocumentChunkRepo
-- findIdsByDocument, findFullTextsByDocuments). The composite index serves those and lookups by
-- caseDocumentId alone, so it replaces the single-column one.

-- CreateIndex
CREATE INDEX "CaseDocumentChunk_caseDocumentId_chunkIndex_idx" ON "CaseDocumentChunk"("caseDocumentId", "chunkIndex");

-- DropIndex
DROP INDEX "CaseDocumentChunk_caseDocumentId_idx";
