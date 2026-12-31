-- Chunks saved without a vector while OpenAI embeddings were unavailable, for the embedding
-- backfill (src/queues/embedding-backfill.ts) and search's keyword picks
-- (DocumentChunkRepo.findIdsWithMissingEmbeddings). Partial, so it holds only those rows and is
-- empty when nothing is waiting. Prisma can't declare a partial index in schema.prisma: like the
-- HNSW index, a later generated migration may try to drop these, so check its SQL before applying.
CREATE INDEX IF NOT EXISTS "CaseDocumentChunk_missing_embedding_idx"
  ON "CaseDocumentChunk" ("caseDocumentId")
  WHERE embedding IS NULL;

CREATE INDEX IF NOT EXISTS "TranscriptionChunk_missing_embedding_idx"
  ON "TranscriptionChunk" ("transcriptionId")
  WHERE embedding IS NULL;
