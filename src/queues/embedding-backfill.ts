import { BEDROCK_EMBEDDING_BACKFILL_DOCUMENTS_PER_RUN } from "../config";
import { redis } from "../lib/redis";
import DocumentChunkRepo, { type VectorSet } from "../repositories/document-chunk.repository";
import TranscriptionChunkRepo from "../repositories/transcription-chunk.repository";
import LlmUsageSvc from "../services/llm-usage.service";
import { bedrockEmbeddingsEnabled, embedTextsBedrock } from "../utils/bedrock-embedding";
import { embeddingsPaused, embedTexts, isEmbeddingUnavailable } from "../utils/embedding";
import logger from "../utils/logger";

/**
 * Fills in chunk vectors that are missing, for both vector sets:
 * - OpenAI (`embedding`): a document or transcript indexed while OpenAI embeddings were
 *   unavailable (no credits or a refused key) is READY with NULL vectors, and keyword search
 *   covers it meanwhile (keyword-chunk-rank.ts). Runs once embedding.ts's cool-down has ended and
 *   stops at the first out-of-credits error.
 * - Bedrock (`embeddingBedrock`, Cohere Embed v4), when BEDROCK_EMBEDDINGS_ENABLED is on: every
 *   chunk, new and old, gets a Bedrock vector, so search can keep matching by meaning while OpenAI
 *   is out (bedrock-embedding.ts). The first runs after it is switched on re-embed every existing
 *   chunk, BEDROCK_EMBEDDING_BACKFILL_DOCUMENTS_PER_RUN documents at a time.
 *
 * Every BACKFILL_INTERVAL_MS. Nothing is reprocessed: no download, OCR or categorization, only the
 * embedding calls. A Redis flag keeps two processes (the API and the extraction worker both start
 * the queue) from doing the same chunks; without Redis it runs anyway, and the UPDATE skips chunks
 * already filled.
 */
const BACKFILL_INTERVAL_MS = 5 * 60_000;
const OPENAI_ITEMS_PER_RUN = 20;
const CHUNKS_PER_CALL = 64;
const LOCK_KEY = "embedding-backfill:running";
const LOCK_TTL_S = 15 * 60;

export interface BackfillResult {
  documents: number;
  transcriptions: number;
  chunks: number;
  /** Bedrock vectors written this run (a subset of `chunks`). */
  bedrockChunks: number;
  /** True when OpenAI refused again part way, so the rest waits for the next run. */
  stoppedUnavailable: boolean;
}

type Embed = (texts: string[]) => Promise<number[][]>;

/** Embeds one item's missing chunks for one vector set; returns how many it filled. */
async function fill(
  findMissing: (limit: number) => Promise<{ id: string; chunkText: string }[]>,
  write: (rows: { id: string; embedding: number[] }[]) => Promise<number>,
  embed: Embed,
): Promise<number> {
  let filled = 0;
  for (;;) {
    const chunks = (await findMissing(CHUNKS_PER_CALL)).filter((c) => c.chunkText.trim());
    if (!chunks.length) return filled;
    const vectors = await embed(chunks.map((c) => c.chunkText));
    const written = await write(chunks.map((c, i) => ({ id: c.id, embedding: vectors[i] })));
    filled += written;
    // Nothing written means another process got there first; stop rather than loop on the same rows.
    if (written === 0) return filled;
  }
}

/** One pass over documents, then transcripts, for one vector set. */
async function fillSet(set: VectorSet, itemsPerRun: number, embed: Embed, result: BackfillResult): Promise<void> {
  for (const documentId of await DocumentChunkRepo.findDocumentIdsMissingEmbeddings(itemsPerRun, undefined, set)) {
    // Attributed in the usage ledger to the document's owner, as indexing is.
    const filled = await LlmUsageSvc.runInDocumentScope(documentId, () =>
      fill(
        (limit) => DocumentChunkRepo.findChunksMissingEmbeddings(documentId, limit, undefined, set),
        (rows) => DocumentChunkRepo.setEmbeddings(rows, undefined, set),
        embed,
      ),
    );
    if (filled) result.documents++;
    result.chunks += filled;
    if (set === "bedrock") result.bedrockChunks += filled;
  }
  for (const transcriptionId of await TranscriptionChunkRepo.findTranscriptionIdsMissingEmbeddings(itemsPerRun, undefined, set)) {
    const filled = await fill(
      (limit) => TranscriptionChunkRepo.findChunksMissingEmbeddings(transcriptionId, limit, undefined, set),
      (rows) => TranscriptionChunkRepo.setEmbeddings(rows, undefined, set),
      embed,
    );
    if (filled) result.transcriptions++;
    result.chunks += filled;
    if (set === "bedrock") result.bedrockChunks += filled;
  }
}

export async function backfillMissingEmbeddingsOnce(): Promise<BackfillResult> {
  const result: BackfillResult = { documents: 0, transcriptions: 0, chunks: 0, bedrockChunks: 0, stoppedUnavailable: false };
  const openai = !embeddingsPaused();
  const bedrock = bedrockEmbeddingsEnabled();
  if (!openai && !bedrock) return result;
  const locked = await redis.setIfAbsent(LOCK_KEY, Date.now(), LOCK_TTL_S);
  if (locked === false) return result;
  try {
    if (openai) {
      await fillSet("openai", OPENAI_ITEMS_PER_RUN, (texts) => embedTexts(texts), result).catch((err) => {
        if (isEmbeddingUnavailable(err)) result.stoppedUnavailable = true;
        else logger.error("Embedding backfill (OpenAI) failed", { err });
      });
    }
    // Independent of OpenAI: the Bedrock set is what search uses while OpenAI is out.
    if (bedrock) {
      await fillSet("bedrock", BEDROCK_EMBEDDING_BACKFILL_DOCUMENTS_PER_RUN, (texts) => embedTextsBedrock(texts, "search_document"), result).catch(
        (err) => logger.error("Embedding backfill (Bedrock) failed", { err }),
      );
    }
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
