import DocumentExtractionSvc from "../services/document-extraction.service";
import DocumentRepo from "../repositories/document.repository";
import { sendMessageBatch, receiveMessages, deleteMessage, withVisibilityHeartbeat } from "../lib/sqs";
import { DOCUMENT_EXTRACTION_QUEUE_URL } from "../config";
import logger from "../utils/logger";
import { startEmbeddingBackfill } from "./embedding-backfill";

/** One doc at a time: parallel PDFs OOM a small EC2 and blow the OpenAI 5M TPM cap. */
const CONCURRENCY = 1;
// Generous ceiling for a large multi-page PDF's extraction + embedding — renewed well before
// expiry (see withVisibilityHeartbeat) so this is a safety margin, not a real limit.
const VISIBILITY_TIMEOUT_SECONDS = 600;
// Hard ceiling on a single job, independent of whatever it's actually doing. Nothing this
// pipeline calls (S3, Prisma, Textract's own poll loop, OpenAI embeddings) has a matching outer
// timeout of its own — a single hung call (observed: stuck before extraction's own first log
// line, almost certainly the initial DocumentRepo.findByIdWithFile lookup or the S3 download)
// pins `active` at CONCURRENCY forever, which — since CONCURRENCY is 1 — silently and
// permanently stops the *entire* queue from pulling any further work, with no error logged
// anywhere. Set comfortably above the ~10-minute Textract OCR poll ceiling (TEXTRACT_ASYNC_
// MAX_POLL_ATTEMPTS * TEXTRACT_ASYNC_POLL_INTERVAL_MS) so a legitimately slow scanned PDF is
// never mistaken for a hang.
const JOB_HARD_TIMEOUT_MS = 15 * 60_000;
// That ceiling was sized for uploads of at most 25 MB; uploads now have no size limit, and download,
// extraction, embedding and storage all grow with size. Each MB past 25 adds this much, so a
// 1 GB file gets ~2.8 hours. A file's size is reported by DocumentExtractionSvc.process once
// known (see jobHardTimeoutMs / runOne). Note PENDING_SWEEP_MIN_AGE_MS below: the sweep skips
// documents this process is running, but another instance's sweep can't see them.
const JOB_TIMEOUT_BASE_BYTES = 25 * 1024 * 1024;
const JOB_TIMEOUT_MS_PER_EXTRA_MB = 10_000;

/** Hard ceiling for one extraction job on a file of `fileSizeBytes` — JOB_HARD_TIMEOUT_MS up to
 * 25 MB, plus JOB_TIMEOUT_MS_PER_EXTRA_MB for each MB beyond. */
export function jobHardTimeoutMs(fileSizeBytes: number | null | undefined): number {
  const extraMb = Math.max(0, (fileSizeBytes ?? 0) - JOB_TIMEOUT_BASE_BYTES) / (1024 * 1024);
  return JOB_HARD_TIMEOUT_MS + Math.ceil(extraMb) * JOB_TIMEOUT_MS_PER_EXTRA_MB;
}
// How often to re-scan the DB for PENDING/FAILED documents nobody's actively working on.
// Without this, the only time a stuck document (enqueue silently lost, process restarted
// mid-batch, etc. — see JOB_HARD_TIMEOUT_MS's own note on this queue's single points of
// failure) ever gets picked back up is the *next* server boot's one-time reload below —
// observed in practice: a batch upload where all but one document sat PENDING for hours with
// zero retry, discovered only when a lawyer asked why their documents were still "indexing."
const PENDING_SWEEP_INTERVAL_MS = 5 * 60_000;
// Only sweep documents older than this — createdAt is upload time, not "extraction attempt
// started" time (the model has no separate timestamp for that), so a document uploaded
// moments ago that's still legitimately waiting its turn in a large batch must not be mistaken
// for stuck. Comfortably above JOB_HARD_TIMEOUT_MS so a single slow-but-healthy job in front of
// it in the queue can't cause a false re-enqueue either.
const PENDING_SWEEP_MIN_AGE_MS = 20 * 60_000;
// An empty (0-byte) upload can never successfully extract — DocumentExtractionSvc.process always
// resolves it straight to FAILED (trimmedPages.length === 0) — so it has no terminal state the
// sweep above will ever stop re-queuing on its own; left alone it would bounce PENDING -> FAILED
// forever, once per PENDING_SWEEP_INTERVAL_MS, indefinitely. Evicted outright after a full day
// (chosen so it can't ever race a legitimate one still finishing its first attempt) rather than
// just left FAILED, so the doc doesn't sit in "pending limbo" in the DB/UI.
const EMPTY_DOCUMENT_EVICTION_MS = 24 * 60 * 60_000;

interface WaitItem {
  documentId: string;
  /** null for an item that was never actually an SQS message (the enqueue-failed fallback, or
   * a PENDING doc re-queued from the DB on boot) — nothing to delete/ack for those. */
  receiptHandle: string | null;
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * SQS queue for case-document extraction. Confirm endpoints send a message per document id;
 * a small worker pool long-polls and runs `DocumentExtractionSvc.process` one at a time per
 * slot. If a send fails (network blip, misconfigured queue), the job falls back to an
 * in-memory list with the same concurrency cap rather than being silently dropped.
 */
export default class DocumentExtractionQueue {
  private static running = false;
  private static active = 0;
  private static memoryWait: WaitItem[] = [];
  // Document ids this process currently has a job running for (CONCURRENCY is 1, so at most
  // one entry today, but tracked as a set for when that changes) — the periodic sweep excludes
  // these plus whatever's already sitting in memoryWait, so it never re-queues a document that
  // isn't actually stuck, just because it hasn't reached READY/FAILED yet.
  private static activeDocumentIds = new Set<string>();

  static enqueue(documentId: string): void {
    this.enqueueMany([documentId]);
  }

  static enqueueMany(documentIds: string[]): void {
    const ids = documentIds.filter(Boolean);
    if (ids.length === 0) return;

    sendMessageBatch(DOCUMENT_EXTRACTION_QUEUE_URL, ids).catch((err) => {
      logger.error("Failed to enqueue document extraction jobs", { err, count: ids.length });
      this.memoryWait.push(...ids.map((documentId) => ({ documentId, receiptHandle: null })));
      this.pump();
    });
  }

  static start(): void {
    if (this.running) return;
    this.running = true;
    void this.run();
  }

  private static async run(): Promise<void> {
    // Runs before the reload below so a doc that's already past the eviction age at boot gets
    // deleted instead of re-queued for yet another doomed attempt.
    await this.evictStaleEmptyDocuments();
    // Nothing can legitimately be in flight yet at boot, so no age filter here — every
    // PENDING/FAILED document found is unambiguously stuck from a prior process's lifetime.
    await this.reloadStuckDocuments();

    void this.fetchLoop();
    void this.sweepLoop();
    // Vectors for chunks indexed while OpenAI embeddings were unavailable (embedding-backfill.ts).
    startEmbeddingBackfill();
    this.pump();
  }

  /** Shared by the boot-time reload (no age filter — see run()) and the periodic sweep (age-
   * filtered — see PENDING_SWEEP_MIN_AGE_MS) so both push into the same memoryWait/pump path
   * rather than duplicating it. */
  private static async reloadStuckDocuments(olderThanMs?: number): Promise<void> {
    const pending = await DocumentRepo.listPendingForExtraction(olderThanMs).catch((err) => {
      logger.error("Document extraction queue: failed to load PENDING documents", { err });
      return [] as { id: string }[];
    });
    if (pending.length === 0) return;

    const alreadyQueued = new Set(this.memoryWait.map((item) => item.documentId));
    const toQueue = pending.filter((doc) => !this.activeDocumentIds.has(doc.id) && !alreadyQueued.has(doc.id));
    if (toQueue.length === 0) return;

    this.memoryWait.push(...toQueue.map((doc) => ({ documentId: doc.id, receiptHandle: null })));
    this.pump();
  }

  private static async sweepLoop(): Promise<void> {
    while (this.running) {
      await sleep(PENDING_SWEEP_INTERVAL_MS);
      if (!this.running) return;
      await this.evictStaleEmptyDocuments();
      await this.reloadStuckDocuments(PENDING_SWEEP_MIN_AGE_MS);
    }
  }

  private static async evictStaleEmptyDocuments(): Promise<void> {
    await DocumentRepo.deleteStaleEmpty(EMPTY_DOCUMENT_EVICTION_MS).catch((err) => {
      logger.error("Document extraction queue: failed to evict stale empty documents", { err });
    });
  }

  private static async fetchLoop(): Promise<void> {
    while (this.running) {
      const available = CONCURRENCY - this.active - this.memoryWait.length;
      if (available <= 0) {
        await sleep(200);
        continue;
      }

      const messages = await receiveMessages(DOCUMENT_EXTRACTION_QUEUE_URL, available, VISIBILITY_TIMEOUT_SECONDS);
      if (messages.length > 0) {
        this.memoryWait.push(...messages.map((m) => ({ documentId: m.body, receiptHandle: m.receiptHandle })));
        this.pump();
      }
    }
  }

  private static pump(): void {
    if (!this.running) return;

    while (this.active < CONCURRENCY && this.memoryWait.length > 0) {
      const item = this.memoryWait.shift();
      if (!item) break;
      this.runOne(item);
    }
  }

  private static runOne(item: WaitItem): void {
    this.active += 1;
    this.activeDocumentIds.add(item.documentId);
    // Guards against releasing the slot twice — once from the hard-timeout race below, and
    // again later if the real job eventually settles on its own after all.
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active -= 1;
      this.activeDocumentIds.delete(item.documentId);
      this.pump();
    };

    // Starts at the small-file ceiling; process() reports the file's size once it knows it, which
    // can only push the deadline later (see jobHardTimeoutMs).
    const startedAt = Date.now();
    let deadline = startedAt + JOB_HARD_TIMEOUT_MS;
    const onFileSize = (bytes: number) => {
      deadline = Math.max(deadline, startedAt + jobHardTimeoutMs(bytes));
    };

    const job = withVisibilityHeartbeat(DOCUMENT_EXTRACTION_QUEUE_URL, item.receiptHandle, VISIBILITY_TIMEOUT_SECONDS, () =>
      DocumentExtractionSvc.process(item.documentId, { onFileSize }),
    );

    // Races the real job against a hard ceiling — see JOB_HARD_TIMEOUT_MS. This can't cancel a
    // genuinely stuck native/network call underneath `job` (JS has no way to do that), so if it
    // does eventually settle, the `.finally()` below still runs and cleans up normally (deleting
    // the message, or — since `released` is already true — being a no-op on `release()`). If it
    // never settles, the SQS message was never deleted, so its own visibility timeout expiring
    // naturally hands it to a fresh attempt later — this is purely about not letting one stuck
    // job block every other document in every other case in the meantime.
    // Re-arms until `deadline` (which onFileSize may have moved) has actually passed.
    const timedOut = new Promise<true>((resolve) => {
      const check = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) resolve(true);
        else setTimeout(check, remaining);
      };
      setTimeout(check, JOB_HARD_TIMEOUT_MS);
    });
    // Both branches of .then() resolve to false (not just the fulfilled one) so a rejection
    // from `job` can never make this race itself reject — that path is already fully handled
    // below via job.catch(), this is purely "did the real job settle in time, one way or another".
    void Promise.race([job.then(() => false as const, () => false as const), timedOut]).then((didTimeOut) => {
      if (!didTimeOut) return;
      logger.error("Document extraction queue: job exceeded hard timeout, releasing worker slot", {
        documentId: item.documentId,
        timeoutMs: deadline - startedAt,
      });
      release();
    });

    job
      .catch((err) => {
        logger.error("Document extraction queue: job failed", { err, documentId: item.documentId });
      })
      .finally(async () => {
        if (item.receiptHandle) {
          await deleteMessage(DOCUMENT_EXTRACTION_QUEUE_URL, item.receiptHandle).catch((err) => {
            logger.error("Document extraction queue: failed to delete message", { err, documentId: item.documentId });
          });
        }
        release();
      });
  }
}
