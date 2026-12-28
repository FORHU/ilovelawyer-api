import { embedTexts, isEmbeddingUnavailable } from "./embedding";

/**
 * embedTexts for indexing. When OpenAI embeddings are unavailable (no credits or a refused key,
 * EmbeddingUnavailableError), marks `deferred.embeddings` and answers null instead of throwing, so
 * the chunks are saved without vectors, the document or transcript still becomes READY (keyword
 * search finds it), and the embedding backfill (queues/embedding-backfill.ts) adds the vectors
 * once OpenAI answers again. Once deferred, later calls for the same document don't ask OpenAI.
 * Any other error is thrown as before.
 *
 * In its own module so it calls embedTexts through its import, which tests can stub.
 */
export async function embedTextsOrDefer(texts: string[], deferred: { embeddings: boolean }): Promise<number[][] | null> {
  if (deferred.embeddings) return null;
  try {
    return await embedTexts(texts);
  } catch (err) {
    if (!isEmbeddingUnavailable(err)) throw err;
    deferred.embeddings = true;
    return null;
  }
}
