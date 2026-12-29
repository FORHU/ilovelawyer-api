-- The second set of chunk vectors: Cohere Embed v4 on Amazon Bedrock (src/utils/bedrock-embedding.ts),
-- searched only while OpenAI embeddings are unavailable. Empty until BEDROCK_EMBEDDINGS_ENABLED is on
-- and the embedding backfill fills it, so the indexes below are built on an empty column.
ALTER TABLE "CaseDocumentChunk" ADD COLUMN IF NOT EXISTS "embeddingBedrock" vector(1536);
ALTER TABLE "TranscriptionChunk" ADD COLUMN IF NOT EXISTS "embeddingBedrock" vector(1536);

-- Nearest-neighbour search on the Bedrock vectors, as CaseDocumentChunk_embedding_hnsw_idx does for
-- OpenAI's. Prisma can't declare these: a later generated migration may try to drop them.
CREATE INDEX IF NOT EXISTS "CaseDocumentChunk_embeddingBedrock_hnsw_idx"
  ON "CaseDocumentChunk" USING hnsw ("embeddingBedrock" vector_cosine_ops);

-- Chunks still waiting for a Bedrock vector, for the backfill.
CREATE INDEX IF NOT EXISTS "CaseDocumentChunk_missing_embedding_bedrock_idx"
  ON "CaseDocumentChunk" ("caseDocumentId") WHERE "embeddingBedrock" IS NULL;
CREATE INDEX IF NOT EXISTS "TranscriptionChunk_missing_embedding_bedrock_idx"
  ON "TranscriptionChunk" ("transcriptionId") WHERE "embeddingBedrock" IS NULL;
