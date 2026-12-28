import { redis } from "../lib/redis";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import TranscriptionChunkRepo from "../repositories/transcription-chunk.repository";
import LlmUsageSvc from "../services/llm-usage.service";
import { embeddingsPaused, embedTexts, isEmbeddingUnavailable } from "../utils/embedding";
import logger from "../utils/logger";

/**
 * Fills in the vectors of chunks saved without one: a document or transcript indexed while OpenAI
 * embeddings were unavailable (no credits or a refused key) is READY with NULL vectors, and keyword
 * search covers it meanwhile (keyword-chunk-rank.ts). Every BACKFILL_INTERVAL_MS, once embedding.ts's
 * cool-down has ended, embeds those chunks in batches and writes the vectors, oldest documents
 * first, until none are left or OpenAI refuses again. Nothing is reprocessed: no download, OCR or
 * categorization, only the embedding call.
 *
 * A Redis flag keeps two processes (the API and the extraction worker both start the queue) from
 * embedding the same chunks; without Redis it runs anyway, and the UPDATE skips chunks already filled.
 */
const BACKFILL_INTERVAL_MS = 5 * 60_000;
const ITEMS_PER_RUN = 20;
const CHUNKS_PER_CALL = 64;
const LOCK_KEY = "embedding-backfill:running";
const LOCK_TTL_S = 15 * 60;

export interface BackfillResult {
  documents: number;
  transcriptions: number;
  chunks: number;
  /** True when OpenAI refused again part way, so the rest waits for the next run. */
  stoppedUnavailable: boolean;
}

/** Embeds one item's missing chunks; returns how many it filled. */
async function fill(
  findMissing: (limit: number) => Promise<{ id: string; chunkText: string }[]>,
  write: (rows: { id: string; embedding: number[] }[]) => Promise<number>,
): Promise<number> {
  let filled = 0;
  for (;;) {
    const chunks = (await findMissing(CHUNKS_PER_CALL)).filter((c) => c.chunkText.trim());
    if (!chunks.length) return filled;
    const vectors = await embedTexts(chunks.map((c) => c.chunkText));
    const written = await write(chunks.map((c, i) => ({ id: c.id, embedding: vectors[i] })));
    filled += written;
    // Nothing written means another process got there first; stop rather than loop on the same rows.
    if (written === 0) return filled;
  }
}

export async function backfillMissingEmbeddingsOnce(): Promise<BackfillResult> {
  const result: BackfillResult = { documents: 0, transcriptions: 0, chunks: 0, stoppedUnavailable: false };
  if (embeddingsPaused()) return result;
  const locked = await redis.setIfAbsent(LOCK_KEY, Date.now(), LOCK_TTL_S);
  if (locked === false) return result;
  try {
    for (const documentId of await DocumentChunkRepo.findDocumentIdsMissingEmbeddings(ITEMS_PER_RUN)) {
      // Attributed in the usage ledger to the document's owner, as indexing is.
      const filled = await LlmUsageSvc.runInDocumentScope(documentId, () =>
        fill(
          (limit) => DocumentChunkRepo.findChunksMissingEmbeddings(documentId, limit),
          (rows) => DocumentChunkRepo.setEmbeddings(rows),
        ),
      );
      if (filled) result.documents++;
      result.chunks += filled;
    }
    for (const transcriptionId of await TranscriptionChunkRepo.findTranscriptionIdsMissingEmbeddings(ITEMS_PER_RUN)) {
      const filled = await fill(
        (limit) => TranscriptionChunkRepo.findChunksMissingEmbeddings(transcriptionId, limit),
        (rows) => TranscriptionChunkRepo.setEmbeddings(rows),
      );
      if (filled) result.transcriptions++;
      result.chunks += filled;
    }
  } catch (err) {
    if (isEmbeddingUnavailable(err)) result.stoppedUnavailable = true;
    else logger.error("Embedding backfill failed", { err });
  } finally {
    if (locked) await redis.del(LOCK_KEY).catch(() => undefined);
  }
  if (result.chunks || result.stoppedUnavailable) logger.info("Embedding backfill", { ...result });
  return result;
}

let timer: NodeJS.Timeout | null = null;

/** Starts the periodic backfill once per process (DocumentExtractionQueue.start calls it). */
export function startEmbeddingBackfill(): void {
  if (timer) return;
  timer = setInterval(() => {
    void backfillMissingEmbeddingsOnce().catch((err) => logger.error("Embedding backfill failed", { err }));
  }, BACKFILL_INTERVAL_MS);
  timer.unref?.();
}
