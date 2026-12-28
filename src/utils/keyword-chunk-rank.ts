import DocumentChunkRepo, { type VectorSet } from "../repositories/document-chunk.repository";
import { BM25 } from "./bm25";

/**
 * Search without embeddings: BM25 keyword ranking over a case's chunk text, for when the
 * question can't be embedded (OpenAI out of credits, a refused key, an outage). The stored
 * chunk vectors only match vectors from the same OpenAI model, so no other embedding model can
 * stand in for it; keyword ranking needs no vectors at all. It finds the question's own words
 * (names, dates, clause numbers) but not paraphrases, so it is the backup, not the main ranking.
 */

/** BM25 reads chunk text in this process, so the text it reads is capped: newest documents first
 * (the order callers pass), each up to KEYWORD_MAX_CHARS_PER_DOCUMENT, all of them up to
 * KEYWORD_MAX_TOTAL_CHARS. A case past that is ranked on what fits; the documents left out are
 * still listed to chat-wonder, which can fetch them itself. */
export const KEYWORD_MAX_CHARS_PER_DOCUMENT = 400_000;
export const KEYWORD_MAX_TOTAL_CHARS = 2_000_000;

export interface KeywordChunk {
  id: string;
  caseDocumentId: string;
  chunkText: string;
}

/** Chunk ids ranked by BM25 against `query`, best first, in the shape the embedding search
 * returns: at most `perDocumentFloor` chunks from any one document and `limit` in all. Chunks
 * that share no word with the question are left out, so an empty list means nothing matched. */
export function keywordRankedChunkIds(
  chunks: readonly KeywordChunk[],
  query: string,
  perDocumentFloor: number,
  limit: number,
): string[] {
  if (!chunks.length || !query.trim() || perDocumentFloor < 1 || limit < 1) return [];
  const scores = new BM25(chunks.map((c) => c.chunkText)).scores(query);
  const order = chunks
    .map((_, i) => i)
    .filter((i) => Number.isFinite(scores[i]) && scores[i] > 0)
    .sort((a, b) => scores[b] - scores[a] || a - b);
  const perDocument = new Map<string, number>();
  const picked: string[] = [];
  for (const i of order) {
    const { id, caseDocumentId } = chunks[i];
    const taken = perDocument.get(caseDocumentId) ?? 0;
    if (taken >= perDocumentFloor) continue;
    perDocument.set(caseDocumentId, taken + 1);
    picked.push(id);
    if (picked.length >= limit) break;
  }
  return picked;
}

/** The embedding search's chunk ids, plus keyword picks from any of `documentIds` that still has
 * chunks without a vector (indexed while OpenAI embeddings were unavailable, not yet reached by
 * the backfill), in the vector set `set` that was searched. The vector search can't see those chunks, so without this a document uploaded
 * during an outage would be left out of chat while the rest of the case is searched by meaning.
 * One cheap query when every document is embedded. */
export async function withKeywordPicksForUnembedded(
  vectorIds: readonly string[],
  documentIds: readonly string[],
  query: string,
  perDocumentFloor: number,
  limit: number,
  set: VectorSet = "openai",
): Promise<string[]> {
  const missing = await DocumentChunkRepo.findIdsWithMissingEmbeddings([...documentIds], undefined, set);
  if (!missing.size) return [...vectorIds];
  const picks = await keywordChunkIdsForDocuments(documentIds.filter((id) => missing.has(id)), query, perDocumentFloor, limit);
  const seen = new Set(vectorIds);
  return [...vectorIds, ...picks.filter((id) => !seen.has(id))];
}

/** Loads the documents' chunk text (within the caps above) and ranks it with
 * keywordRankedChunkIds. `documentIds` newest first, as the search callers already list them. */
export async function keywordChunkIdsForDocuments(
  documentIds: readonly string[],
  query: string,
  perDocumentFloor: number,
  limit: number,
): Promise<string[]> {
  const chunks: KeywordChunk[] = [];
  let total = 0;
  for (const caseDocumentId of documentIds) {
    const room = KEYWORD_MAX_TOTAL_CHARS - total;
    if (room <= 0) break;
    const rows = await DocumentChunkRepo.findByDocument(caseDocumentId, {
      maxChars: Math.min(KEYWORD_MAX_CHARS_PER_DOCUMENT, room),
    });
    for (const row of rows) {
      chunks.push({ id: row.id, caseDocumentId, chunkText: row.chunkText });
      total += row.charCount;
    }
  }
  return keywordRankedChunkIds(chunks, query, perDocumentFloor, limit);
}
