import DocumentChunkRepo from "../repositories/document-chunk.repository";
import { bedrockEmbeddingsEnabled, embedQueryBedrock } from "./bedrock-embedding";
import { withKeywordPicksForUnembedded } from "./keyword-chunk-rank";
import logger from "./logger";

/**
 * Search by meaning while OpenAI embeddings are unavailable: the question is embedded with Cohere
 * Embed v4 on Bedrock and compared with the chunks' Bedrock vectors (never with OpenAI's). Chunks
 * the backfill hasn't given a Bedrock vector yet are ranked by keywords and added. Each function
 * answers null when Bedrock embeddings are off or fail, so the caller goes on to keyword ranking
 * alone, as before.
 */

export async function bedrockScopeChunkIds(
  scope: { caseId: string } | { consultationId: string },
  readyDocIds: string[],
  query: string,
  perDocumentFloor: number,
  limit: number,
): Promise<string[] | null> {
  if (!bedrockEmbeddingsEnabled()) return null;
  try {
    const vector = await embedQueryBedrock(query);
    const rows =
      "caseId" in scope
        ? await DocumentChunkRepo.findRelevantByCase(scope.caseId, vector, perDocumentFloor, undefined, 1, "bedrock")
        : await DocumentChunkRepo.findRelevantByConsultation(scope.consultationId, vector, perDocumentFloor, undefined, 1, "bedrock");
    return await withKeywordPicksForUnembedded(rows.map((r) => r.id), readyDocIds, query, perDocumentFloor, limit, "bedrock");
  } catch (err) {
    logger.warn("Case search: Bedrock embedding search failed, using keywords", { err });
    return null;
  }
}

export async function bedrockDocumentChunkIds(caseDocumentId: string, query: string, limit: number): Promise<string[] | null> {
  if (!bedrockEmbeddingsEnabled()) return null;
  try {
    const vector = await embedQueryBedrock(query);
    const ids = await DocumentChunkRepo.findRelevantByDocument(caseDocumentId, vector, limit, undefined, "bedrock");
    return await withKeywordPicksForUnembedded(ids, [caseDocumentId], query, limit, limit, "bedrock");
  } catch (err) {
    logger.warn("Document search: Bedrock embedding search failed, using keywords", { err });
    return null;
  }
}
