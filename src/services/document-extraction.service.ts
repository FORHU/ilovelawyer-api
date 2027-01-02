import { maskResidentNumbers } from "../utils/kr-resident-number";
import { DocumentFailureReason, Prisma, RagStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { emitToUser, type DocumentSocketEvent, type DocumentSocketPayload } from "../lib/socket";
import { bumpCaseSnapshotSoon } from "../utils/case-snapshot-cache";
import DocumentRepo from "../repositories/document.repository";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import OrganizationRepo from "../repositories/organization.repository";
import { deleteFromS3, downloadObjectToTempFile, s3UriForKey } from "../utils/s3";
import { extractPagesFromFile, isImageDocument, type ExtractedPage } from "../utils/document-text-extraction";
import { TRANSCRIBE_JOB_FAILED, transcribeS3Media } from "./transcription.service";
import { MEDIA_DOCUMENT_EXTENSIONS, MEDIA_DOCUMENT_MIME_TYPES, VIDEO_AUDIO_EXTRACT_EXTENSIONS, VIDEO_AUDIO_PULL_MAX_MS } from "../constants";
import { probeS3Video } from "../utils/video-split";
import { audioJobSettings, createMediaConvertJob, getMediaConvertJob, isMediaConvertConfigured, requestTokenFor } from "../lib/mediaconvert";
import VideoAnalysisSvc, { isVideoDocument } from "./video-analysis.service";
import VideoAnalysisRepo from "../repositories/video-analysis.repository";
import { isRecording, RECORDING_LANGUAGES, RECORDINGS_CATEGORY } from "../utils/recording";
import { isTenantCode } from "../types/tenant-code";
import { chunkPages, resolveChunkingProfile } from "../utils/chunking";
import { isEmbeddingUnavailable, isRateLimit } from "../utils/embedding";
import { embedTextsOrDefer } from "../utils/embedding-defer";
import { categorizeDocument, describeImage, extractEvidenceFacts } from "../utils/chatWonder";
import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import FolderSvc from "./folder.service";
import FolderRepo from "../repositories/folder.repository";
import { VISION_FALLBACK_MAX_BYTES } from "../utils/ocr";
import logger from "../utils/logger";
import LlmUsageSvc from "./llm-usage.service";
import ConsentSvc from "./consent.service";
import GraphifyEventsSvc from "./graphify-events.service";
import ClientJobNoticesSvc from "./client-job-notices.service";

/**
 * Transcribes mp3/mp4 evidence. Music, sound effects and silent screen recordings complete
 * successfully in Transcribe but return zero words — an empty transcript would otherwise fall
 * into the "no text extracted" branch, mark the document FAILED, and get re-swept (and
 * re-transcribed, billably) forever. A short placeholder indexes it as a normal READY document
 * so the file is still findable by name and the case's evidence list isn't stuck on an error.
 */
/** #193: why reading a file threw. Only the file's own fault is CORRUPTED or UNSUPPORTED; an AWS,
 * network or disk error is ours (PROCESSING_FAILED), so the client isn't told a good file is broken. */
export function failureReasonOf(err: unknown, stage: "read" | "transcribe"): DocumentFailureReason {
  const e = (err ?? {}) as { message?: unknown; code?: unknown; $metadata?: unknown };
  const message = typeof e.message === "string" ? e.message : "";
  if (stage === "transcribe") return message.startsWith(TRANSCRIBE_JOB_FAILED) ? "UNSUPPORTED" : "PROCESSING_FAILED";
  if (message.startsWith("Unsupported document type")) return "UNSUPPORTED";
  if (e.$metadata || (typeof e.code === "string" && /^E[A-Z]+$/.test(e.code))) return "PROCESSING_FAILED";
  return "CORRUPTED";
}

/** mov, avi and mkv: AWS Transcribe doesn't take these containers, so AWS Elemental MediaConvert
 * pulls their audio track out to M4A in S3, next to the upload, for the job to read; it is
 * removed after. Nothing is downloaded: the track is found from the file's header in S3, and
 * MediaConvert reads and writes S3 itself. A file with no audio track has no transcript to make.
 * Returns null for any other file. */
export async function transcribeExtractedAudio(
  s3Key: string,
  documentId: string,
  filename: string,
  languageOptions?: string[],
  onTimed?: (timed: string) => void,
): Promise<string | null> {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (!VIDEO_AUDIO_EXTRACT_EXTENSIONS.includes(ext)) return null;
  if (!isMediaConvertConfigured()) {
    // Our setup, not the file: PROCESSING_FAILED (failureReasonOf), so the client isn't told it's broken.
    throw Object.assign(new Error(`MEDIACONVERT_ROLE_ARN is not set, so the audio of a .${ext} file can't be pulled out for transcription`), { code: "EMEDIACONVERT" });
  }
  const probe = await probeS3Video(s3Key);
  if (!probe.hasAudio) return `[Video file "${filename}" has no audio track, so there is no transcript to index.]`;

  // Named from the file's ETag, not the time: a retry of the same pull gets MediaConvert's earlier
  // job back (same request token), and that job wrote to this same key.
  const version = requestTokenFor(`${documentId}:audio:${probe.etag ?? s3Key}`).slice(0, 16);
  const audioBase = `transcribe-audio/${documentId}-${version}`;
  const audioKey = `${audioBase}.m4a`;
  const jobId = await createMediaConvertJob(audioJobSettings(s3UriForKey(s3Key), s3UriForKey(audioBase)), `${documentId}:audio:${probe.etag ?? s3Key}`, { documentId });
  try {
    await waitForMediaConvert(jobId, documentId);
    return (await transcribeS3Media(audioKey, `document-${documentId}`, { languageOptions, onTimed })).trim();
  } finally {
    await deleteFromS3(audioKey).catch((err) => logger.warn("Document extraction: could not remove extracted audio", { err, documentId }));
  }
}

/** Waits for a MediaConvert job, checking every AUDIO_PULL_POLL_MS. Throws when it fails or takes
 * longer than VIDEO_AUDIO_PULL_MAX_MS. */
async function waitForMediaConvert(jobId: string, documentId: string): Promise<void> {
  const deadline = Date.now() + VIDEO_AUDIO_PULL_MAX_MS;
  for (;;) {
    const job = await getMediaConvertJob(jobId);
    if (job.status === "COMPLETE") return;
    if (job.status === "ERROR" || job.status === "CANCELED") {
      throw Object.assign(new Error(`MediaConvert could not pull the audio out: ${job.error ?? job.status}`), { code: "EMEDIACONVERT" });
    }
    if (Date.now() > deadline) throw Object.assign(new Error("MediaConvert took too long to pull the audio out"), { code: "EMEDIACONVERT" });
    logger.debug("Document extraction: waiting on MediaConvert", { documentId, jobId, status: job.status });
    await new Promise((resolve) => setTimeout(resolve, AUDIO_PULL_POLL_MS));
  }
}

const AUDIO_PULL_POLL_MS = 10_000;

/** `onTimed` is given the transcript with a time on every line (a video's analysis keeps it). */
async function transcribeMedia(
  s3Key: string,
  documentId: string,
  filename: string,
  tenantCode: string | undefined,
  onTimed?: (timed: string) => void,
): Promise<string> {
  const languageOptions = isTenantCode(tenantCode) ? RECORDING_LANGUAGES[tenantCode] : undefined;
  const transcript = (
    (await transcribeExtractedAudio(s3Key, documentId, filename, languageOptions, onTimed)) ??
    (await transcribeS3Media(s3Key, `document-${documentId}`, { languageOptions, onTimed }))
  ).trim();
  if (transcript) return transcript;
  logger.info("Document extraction: media has no recognizable speech", { documentId, name: filename });
  return `[Audio/video file "${filename}" — no speech was detected, so there is no transcript to index.]`;
}

/**
 * What's indexed for an image OCR found no text in, when the vision-description fallback is
 * also unavailable (no description, oversized image, or the call failed): a photo of damage,
 * an injury, a place. A photo without writing is valid evidence, not a failed upload, so it's
 * READY and findable by name instead of stuck on "Couldn't read" with advice to re-scan it. The
 * AI is told what it doesn't know rather than left to guess.
 */
export function imageWithoutTextPlaceholder(filename: string): string {
  return `[Image "${filename}": a photo or picture with no readable text in it, so what it shows isn't known from the file itself. Ask the client to describe it if it matters.]`;
}

/** The header on what's indexed for a photo when the AI couldn't describe it and only OCR text was
 * read: QA's damp photos carried a "Fictional Test Data" watermark, and that text alone was read as
 * the photo, named its folder and left its note empty (#929). The header tells the AI labelling the
 * file and writing its note that the text may be only a mark on the picture. */
export const OCR_ONLY_PHOTO_HEADER =
  "[A photo the AI couldn't describe. The text below was read from it by OCR and may be only a watermark, label or sign on the picture, not what it shows]";

type VisionUsage = Parameters<typeof describeImage>[2];

/**
 * #159, #929: what the AI reads from a case photo. Structured facts when it's an email or message
 * screenshot, otherwise a description. When that call gives neither (a photo it returned nothing
 * for, facts that are all empty, or a failed call), the plain description is asked for, so a photo
 * of damage isn't left with only the text OCR found on it. Never throws; null when both give nothing.
 */
export async function readCasePhoto(s3Key: string, filename: string, usage: VisionUsage): Promise<string | null> {
  const result = await extractEvidenceFacts(s3Key, filename, usage);
  const facts = result?.facts;
  const factLines = facts
    ? [
        facts.sender?.trim() ? `Sender: ${facts.sender.trim()}` : null,
        facts.date?.trim() ? `Date: ${facts.date.trim()}` : null,
        facts.amount?.trim() ? `Amount: ${facts.amount.trim()}` : null,
        facts.agreement?.trim() ? `What was agreed: ${facts.agreement.trim()}` : null,
      ].filter((line): line is string => line !== null)
    : [];
  if (factLines.length) return ["This is an email or message screenshot. Facts the AI read from it:", ...factLines].join("\n");
  const description = result?.description?.trim();
  if (description) return description;
  logger.info("Document extraction: evidence facts gave nothing for a photo, asking for a plain description", {
    caseId: usage?.caseId,
    gotAnswer: Boolean(result),
  });
  return describeImage(s3Key, filename, usage);
}

/** Chunks embedded and stored per round (see process). A multiple of every chunking tier's
 * embeddingBatchSize (100, 50, 32), so rounds never split a batch. */
export const EMBED_ROUND_CHUNKS = 3_200;

/** The first `maxChars` of a document's text, for auto-categorization — built page by page so a
 * very large document is never joined into one string just to read its opening. */
export function leadingText(pages: ExtractedPage[], maxChars: number): string {
  let out = "";
  for (const page of pages) {
    if (out.length >= maxChars) break;
    out += (out ? "\n\n" : "") + page.text.slice(0, maxChars);
  }
  return out.slice(0, maxChars);
}

export interface ProcessOptions {
  /** Called once the file's size is known (from the row, then again from the actual download),
   * so DocumentExtractionQueue can stretch its hard timeout for a large file. */
  onFileSize?: (bytes: number) => void;
}

export default class DocumentExtractionSvc {
  /**
   * Best-effort live push to the uploader (same `user:<id>` room chat uses). Document.ragStatus
   * in the DB is the source of truth and the web app still reconciles from it, so a failed or
   * skipped emit only costs latency — it must never affect the job, hence the try/catch even
   * though emitToUser documents itself as never throwing.
   */
  private static emit(
    doc: { id: string; userId: string; caseId: string | null; consultationId: string | null },
    event: DocumentSocketEvent,
    ragStatus: RagStatus,
    extra: Pick<DocumentSocketPayload, "pageCount" | "category" | "folderId"> = {},
  ): void {
    // The Terminal refetches its snapshot on this push, so the case's cached copy goes first.
    bumpCaseSnapshotSoon(doc.caseId);
    try {
      const payload: DocumentSocketPayload = {
        documentId: doc.id,
        caseId: doc.caseId,
        consultationId: doc.consultationId,
        ragStatus,
        ...extra,
      };
      emitToUser(doc.userId, event, payload);
    } catch (err) {
      logger.warn("Document extraction: emitToUser failed, continuing without it", { err, event, documentId: doc.id });
    }
  }

  /** Writes ragStatus, then pushes `event`. `updateRagStatus` returns the row, so the emit needs
   * no extra query and works even where the document was never loaded (the catch block). Throws
   * exactly what updateRagStatus throws (e.g. P2025 for a deleted document) — no emit then. */
  private static async setStatus(
    documentId: string,
    ragStatus: RagStatus,
    event: DocumentSocketEvent,
    failureReason?: DocumentFailureReason,
  ): Promise<void> {
    const doc = await DocumentRepo.updateRagStatus(documentId, ragStatus, failureReason);
    DocumentExtractionSvc.emit(doc, event, ragStatus);
    if (ragStatus === "FAILED" && doc.caseId) DocumentExtractionSvc.rereadClientIntake(doc.caseId, doc.userId);
  }

  /** A READY document re-reads a client case's overview through scheduleCasePostExtraction; a FAILED
   * one went nowhere near it. The overview counts every file's state in its fingerprint, so a file
   * that failed left the client's overview stale for good ("Your latest message isn't included yet")
   * until something else happened on the case (client#443). A failure takes the same road as a READY
   * file: the quiet period, waiting until no file on the case is still being read, and the consent
   * check, so a bulk upload with an early failure still reads the case once at the end. Client cases
   * only: a lawyer's case refresh counts READY files alone, which a failure doesn't change. */
  private static rereadClientIntake(caseId: string, userId: string): void {
    void (async () => {
      const { default: CaseRepo } = await import("../repositories/case.repository");
      if (!(await CaseRepo.isClientWorkspaceCase(caseId))) return;
      const { scheduleCasePostExtraction } = await import("../queues/case-post-extraction");
      scheduleCasePostExtraction(caseId, userId);
    })().catch((err) => logger.warn("Client intake: re-read after a failed document couldn't start", { err, caseId }));
  }

  /**
   * Extraction → chunking → embedding → storage pipeline for a Case Document (ADR 0010).
   * Pulled by `DocumentExtractionQueue` after confirm/PATCH/bulk-confirm — never throws,
   * always resolves ragStatus to READY or FAILED.
   */
  static async process(documentId: string, options: ProcessOptions = {}): Promise<void> {
    // Embeddings and categorization made below are attributed, in the usage ledger, to the user and
    // organization that own the document — a queue worker has no request to say so.
    return LlmUsageSvc.runInDocumentScope(documentId, () => DocumentExtractionSvc.processDocument(documentId, options));
  }

  private static async processDocument(documentId: string, options: ProcessOptions = {}): Promise<void> {
    // Set once a multi-round document starts writing chunks outside a transaction — a failure
    // after that must not leave a partial set behind (see the catch).
    let partialChunksWritten = false;
    // Why a throw below failed the document (#193): set while reading the file itself, so the client
    // can tell a broken or unsupported file apart from a failure on our side.
    let failureReason: DocumentFailureReason = "PROCESSING_FAILED";
    try {
      const doc = await DocumentRepo.findByIdWithFile(documentId);
      if (!doc?.file?.s3Key) {
        logger.error("Document extraction: no file/s3Key for document", { documentId });
        await DocumentExtractionSvc.setStatus(documentId, "FAILED", "document:failed", "PROCESSING_FAILED");
        return;
      }

      // Indexing sends the document to AI providers (categorization, image description, embeddings).
      // While the person who added it may not have the AI read their case (ConsentSvc.mayRunAi: AI
      // processing off, or a client who hasn't agreed to sensitive information), it waits as PENDING
      // and nothing leaves; ConsentSvc.set queues it again once they agree.
      if (doc.userId && !(await ConsentSvc.mayRunAi(doc.userId))) {
        logger.info("Document extraction: held, the owner hasn't consented to the AI reading it", { documentId, userId: doc.userId });
        if (doc.ragStatus !== "PENDING") await DocumentRepo.updateRagStatus(documentId, "PENDING");
        return;
      }

      if (doc.ragStatus !== "PENDING") {
        await DocumentRepo.updateRagStatus(documentId, "PENDING");
      }

      const tenantCode = doc.organization?.tenant?.code ?? doc.user?.tenant?.code;
      doc.name = maskResidentNumbers(doc.name, tenantCode);
      logger.info("Document extraction: started", { documentId, name: doc.name });
      if (doc.fileSize) options.onFileSize?.(doc.fileSize);
      // Also resets a re-run FAILED row's badge back to "indexing" on a connected client.
      DocumentExtractionSvc.emit(doc, "document:started", "PENDING");

      const isImage = isImageDocument(doc.mimeType, doc.name);
      // Kicked off now, run concurrently with the download/OCR below instead of after it: the
      // two are independent AI calls, and DocumentExtractionQueue runs one document at a time
      // for the whole platform (CONCURRENCY=1), so adding their latencies together — instead of
      // taking the slower of the two — multiplies straight into every other document queued
      // behind this one. Gated on doc.fileSize (the DB's recorded size at upload time, the same
      // value this already fell back to below) rather than the download's measured byte count,
      // which isn't known until after the download this is meant to run alongside.
      let visionPromise: Promise<string | null> = Promise.resolve(null);
      if (isImage && doc.file.s3Key) {
        if (tenantCode !== "KR" && (doc.fileSize ?? 0) <= VISION_FALLBACK_MAX_BYTES) {
          // #159: a case-evidence image gets the structured extraction (sender/date/amount for an
          // email screenshot, a free-text description otherwise), with the plain describeImage call
          // when that gives nothing (#929, readCasePhoto). Non-case images (no caseId) keep the
          // plain call.
          visionPromise = doc.caseId
            ? readCasePhoto(doc.file.s3Key, doc.name, {
                userId: doc.userId,
                caseId: doc.caseId,
                consultationId: doc.consultationId,
              })
            : describeImage(doc.file.s3Key, doc.name, {
                userId: doc.userId,
                caseId: doc.caseId,
                consultationId: doc.consultationId,
              });
        } else if ((doc.fileSize ?? 0) > VISION_FALLBACK_MAX_BYTES) {
          logger.warn("Document extraction: image exceeds vision fallback size limit, skipping", { documentId, bytes: doc.fileSize });
        }
      }

      // Stage timings — the only way to tell "this document is slow because of OCR/rate
      // limiting/queue backlog" apart from each other after the fact, since none of that
      // showed up as elapsed time anywhere before this.
      const tStart = Date.now();
      // mp3/mp4 evidence has no text layer — transcribe it with AWS Transcribe (the same helpers
      // the Transcription page uses, reading straight from S3 so the file is never buffered here)
      // and index the transcript through the normal pipeline below. A failed/timed-out job throws,
      // which the catch at the bottom resolves to ragStatus FAILED.
      // Everything else is streamed to a temp file rather than buffered (uploads have no size limit),
      // and the file is removed as soon as extraction is done with it.
      const isMedia = isRecording(doc);
      // Only a video has an analysis job whose chunks sit in front of the transcript.
      const isVideo = isMedia && isVideoDocument(doc.mimeType, doc.name);
      // A video's transcript with a time on every line, kept on its analysis job (VideoAnalysisSvc).
      let timedTranscript: string | null = null;
      const download = isMedia ? null : await downloadObjectToTempFile(doc.file.s3Key);
      const tDownloaded = Date.now();
      let extracted: Awaited<ReturnType<typeof extractPagesFromFile>>;
      if (download) {
        options.onFileSize?.(download.bytes);
        try {
          extracted = await extractPagesFromFile(download.path, download.bytes, doc.mimeType, doc.name, doc.file.s3Key);
        } catch (err) {
          failureReason = failureReasonOf(err, "read");
          throw err;
        } finally {
          await download.cleanup();
        }
      } else {
        let text: string;
        try {
          text = await transcribeMedia(doc.file.s3Key, documentId, doc.name, tenantCode, (timed) => {
            timedTranscript = timed;
          });
        } catch (err) {
          failureReason = failureReasonOf(err, "transcribe");
          throw err;
        }
        extracted = { pages: [{ pageNumber: 1, text }], method: "text", ocrAttempted: false };
      }
      let { pages } = extracted;
      let method: string = extracted.method;
      const { ocrAttempted } = extracted;
      const tExtracted = Date.now();
      logger.info("Document extraction: timing (download, extract)", {
        documentId,
        downloadMs: tDownloaded - tStart,
        extractMs: tExtracted - tDownloaded,
        method,
        ocrAttempted,
        pageCount: pages.length,
      });
      let trimmedPages = pages.map((p) => ({ ...p, text: p.text.trim() })).filter((p) => p.text.length > 0);
      // Vision is attempted for every image, not just one OCR read no text in: OCR finding a
      // few characters (a timestamp overlay, a sign, a barcode) says nothing about whether the
      // rest of the photo — the actual scene, damage, injury — has anything worth reading
      // visually. Running both and merging their output means a sign/label's text and the
      // scene it's attached to are never mutually exclusive in what gets indexed.
      if (isImage && doc.file.s3Key) {
        const ocrText = trimmedPages.map((p) => p.text).join("\n");
        const description = await visionPromise;
        if (description && ocrText) {
          trimmedPages = [{
            pageNumber: 1,
            text: `[AI-generated visual description of this photo — it may be imperfect]\n\n${description}\n\n[Text read from the photo by OCR]\n\n${ocrText}`,
          }];
          method = "mixed";
        } else if (description) {
          trimmedPages = [{
            pageNumber: 1,
            text: `[AI-generated visual description — this photo had no machine-readable text; the AI produced the description below from the image and it may be imperfect]\n\n${description}`,
          }];
          method = "vision";
        } else if (!ocrText) {
          logger.info("Document extraction: image has no readable text and no vision description, indexing it by name", { documentId, name: doc.name });
          trimmedPages = [{ pageNumber: 1, text: imageWithoutTextPlaceholder(doc.name) }];
        }
        else {
          // OCR found text but vision produced no description (skipped, as on KR, unavailable, or
          // failed): the OCR text is indexed under a header saying so, method stays "ocr" (#929).
          logger.warn("Document extraction: photo indexed with OCR text only, no AI description", {
            documentId,
            tenantCode,
            ocrChars: ocrText.length,
          });
          trimmedPages = [{ pageNumber: 1, text: `${OCR_ONLY_PHOTO_HEADER}\n\n${ocrText}` }];
        }
      }

      trimmedPages = trimmedPages.map(page => ({ ...page, text: maskResidentNumbers(page.text, tenantCode) }));
      await DocumentRepo.updateExtractionMeta(documentId, {
        pageCount: pages.length,
        extractionMethod: method,
        ocrAttempted,
      });

      // Empty extraction (scanned PDF with failed OCR) counts as failed, not ready. An image
      // always gets a vision description, OCR text, or the placeholder above — it never reaches
      // here. Only a genuinely empty non-image document does.
      if (trimmedPages.length === 0) {
        logger.warn("Document extraction: no text extracted", { documentId, name: doc.name, ocrAttempted });
        await DocumentExtractionSvc.setStatus(documentId, "FAILED", "document:failed", "PROCESSING_FAILED");
        return;
      }

      // Kicked off now (not awaited) so it runs alongside chunking/embedding below rather
      // than adding its own latency to the pipeline — independent of chunk storage, so a
      // failure here (already swallowed inside categorizeDocument) never affects ragStatus.
      // Sliced to what Chat Wonder's categorization prompt actually reads (first 3000
      // chars) so a large document doesn't ship its full text over the wire for nothing.
      // Skipped entirely when the client already supplied a category or a folder (e.g. uploaded
      // straight into a folder, or as part of a folder upload) — that choice must stick, not get
      // silently overwritten once this resolves.
      let categoryPromise: Promise<string | null>;
      if (doc.category?.trim() || doc.folderId) {
        logger.info("Document extraction: skipping auto-categorization, category already set", {
          documentId,
          category: doc.category,
        });
        categoryPromise = Promise.resolve(null);
      } else if (isMedia) {
        // Its text is what someone talks about ("my demand letter"), not what the file is.
        categoryPromise = Promise.resolve(RECORDINGS_CATEGORY);
      } else {
        // A Korean case's groups in the Evidence pane are named in its language, like the rest of it.
        const categoryLanguage = tenantCode === "KR"
          ? (doc.caseId ? await krCaseAnalysisLanguage(doc.caseId, "KR").catch(() => "ko" as const) : "ko")
          : undefined;
        // #929: the case's AI folders go with it, so files of one kind share a folder.
        const owner = doc.caseId
          ? { caseId: doc.caseId, consultationId: null }
          : doc.consultationId
            ? { caseId: null, consultationId: doc.consultationId }
            : null;
        const existingCategories = owner
          ? await FolderRepo.listAiFolderNames(owner).catch((err) => {
              logger.warn("Document extraction: couldn't list the case's AI folders for categorization", { err, documentId });
              return [];
            })
          : [];
        categoryPromise = categorizeDocument(leadingText(trimmedPages, 3000), doc.name, {
          userId: doc.userId,
          caseId: doc.caseId,
          consultationId: doc.consultationId,
        }, categoryLanguage, { existingCategories, isImage });
      }

      const totalChars = trimmedPages.reduce((sum, page) => sum + page.text.length, 0);
      const profile = resolveChunkingProfile({
        pageCount: pages.length,
        totalChars,
        fileSizeBytes: doc.fileSize ?? null,
      });
      const chunks = chunkPages(trimmedPages, profile);
      const tChunked = Date.now();
      if (chunks.length === 0) {
        logger.warn("Document extraction: no chunks", { documentId, name: doc.name });
        await DocumentExtractionSvc.setStatus(documentId, "FAILED", "document:failed", "PROCESSING_FAILED");
        return;
      }

      const embeddingBatchSize = profile.embeddingBatchSize;
      const embeddingConcurrency = profile.embeddingConcurrency;
      const totalBatches = Math.ceil(chunks.length / embeddingBatchSize);

      logger.info("Document extraction: embedding", {
        documentId,
        chunks: chunks.length,
        batches: totalBatches,
        rounds: Math.ceil(chunks.length / EMBED_ROUND_CHUNKS),
        tier: profile.tier,
        chunkSize: profile.chunkSize,
        fileSizeBytes: doc.fileSize,
        pageCount: pages.length,
        totalChars,
      });

      // Embedded and stored EMBED_ROUND_CHUNKS at a time, so memory holds one round's embeddings,
      // not the whole document's (1536 floats per chunk — a large upload has hundreds of
      // thousands of chunks). A document that fits in one round keeps the atomic replace (old
      // chunks swapped for new in one transaction); a larger one clears its old chunks first and
      // fills in round by round. It is PENDING meanwhile, which keeps it out of case/consultation
      // retrieval (READY only), and a failure part-way deletes what was written (see the catch).
      const singleRound = chunks.length <= EMBED_ROUND_CHUNKS;
      if (!singleRound) {
        partialChunksWritten = true;
        if (isVideo) {
          // Under the video job's row lock, as in the single-round path (VideoAnalysisRepo.resetPrefix).
          await prisma.$transaction(async (tx) => {
            await DocumentChunkRepo.deleteByDocument(documentId, tx);
            await VideoAnalysisRepo.resetPrefix(documentId, tx);
          });
        } else {
          await DocumentChunkRepo.deleteByDocument(documentId);
        }
      }
      let embedMs = 0;
      let storeMs = 0;
      // Set when OpenAI embeddings turned out to be unavailable (no credits or a refused key): the
      // rest of the chunks are saved without vectors, the document still becomes READY (keyword
      // search finds it), and the embedding backfill fills the vectors in once OpenAI answers again.
      const deferred = { embeddings: false };
      for (let roundStart = 0; roundStart < chunks.length; roundStart += EMBED_ROUND_CHUNKS) {
        const roundChunks = chunks.slice(roundStart, roundStart + EMBED_ROUND_CHUNKS);
        const batches: string[][] = [];
        for (let i = 0; i < roundChunks.length; i += embeddingBatchSize) {
          batches.push(roundChunks.slice(i, i + embeddingBatchSize).map((c) => c.text));
        }

        const tRoundStart = Date.now();
        const rows: { caseDocumentId: string; chunkIndex: number; chunkText: string; charCount: number; embedding: number[] | null; pageNumber: number | null }[] = [];
        for (let i = 0; i < batches.length; i += embeddingConcurrency) {
          const group = batches.slice(i, i + embeddingConcurrency);
          const groupEmbeddings = await Promise.all(group.map((batch) => embedTextsOrDefer(batch, deferred)));
          group.forEach((batch, g) => {
            const baseInRound = (i + g) * embeddingBatchSize;
            batch.forEach((chunk, j) =>
              rows.push({
                caseDocumentId: documentId,
                chunkIndex: roundStart + baseInRound + j,
                chunkText: chunk,
                charCount: chunk.length,
                embedding: groupEmbeddings[g]?.[j] ?? null,
                pageNumber: roundChunks[baseInRound + j]?.pageNumber ?? null,
              }),
            );
          });
          logger.info("Document extraction: embedding progress", {
            documentId,
            completedBatches: Math.min(roundStart / embeddingBatchSize + i + embeddingConcurrency, totalBatches),
            totalBatches,
            tier: profile.tier,
          });
        }
        const tRoundEmbedded = Date.now();
        embedMs += tRoundEmbedded - tRoundStart;

        if (singleRound) {
          // Default interactive-transaction timeout (5s) is tuned for small transactions.
          await prisma.$transaction(
            async (tx) => {
              await DocumentChunkRepo.deleteByDocument(documentId, tx);
              await DocumentChunkRepo.insertMany(rows, tx);
              // The video analysis chunks went with the old chunks (VideoAnalysisRepo.resetPrefix).
              if (isVideo) await VideoAnalysisRepo.resetPrefix(documentId, tx);
            },
            { timeout: Math.min(600_000, Math.max(120_000, rows.length * 40)) },
          );
        } else {
          await DocumentChunkRepo.insertMany(rows);
        }
        storeMs += Date.now() - tRoundEmbedded;
      }

      const tStored = Date.now();
      logger.info("Document extraction: timing (chunk, embed, store)", {
        documentId,
        chunkMs: tChunked - tExtracted,
        embedMs,
        storeMs,
        totalMs: tStored - tStart,
        chunks: chunks.length,
      });

      const { chunkCount, embeddedCount } = await DocumentChunkRepo.verify(documentId);
      if (deferred.embeddings) {
        logger.warn("Document extraction: indexed without embeddings, the backfill will add them", {
          documentId,
          chunks: chunkCount,
          embedded: embeddedCount,
        });
      }
      if (chunkCount !== chunks.length || (!deferred.embeddings && embeddedCount !== chunkCount)) {
        logger.error("Document extraction: chunk verification mismatch", {
          documentId,
          expected: chunks.length,
          chunkCount,
          embeddedCount,
        });
        await DocumentExtractionSvc.setStatus(documentId, "FAILED", "document:failed", "PROCESSING_FAILED");
        return;
      }

      const category = await categoryPromise;
      let savedCategory: string | null = doc.category ?? null;
      if (category) {
        await DocumentRepo.updateCategory(documentId, category)
          .then((current) => {
            savedCategory = current;
          })
          .catch((categoryErr) => {
            logger.warn("Failed to save document category", { categoryErr, documentId });
          });
      }

      // A document with a category and no folder goes into the AI folder of that name — the
      // folder it showed in while folders were only categories. Best-effort, like the category.
      let folderId: string | null = doc.folderId ?? null;
      if (!folderId && savedCategory) {
        await FolderSvc.fileByCategory(doc, savedCategory)
          .then((filed) => {
            folderId = filed;
          })
          .catch((folderErr) => {
            logger.warn("Failed to file document into its category folder", { folderErr, documentId });
          });
      }

      // READY only after the category and folder writes: a client that polls stops once nothing is
      // pending, so a READY seen before the AI filed the document would leave it shown at the top
      // level until a reload. The event follows for the same reason.
      await DocumentRepo.updateRagStatus(documentId, "READY");
      logger.info("Document extraction: ready", { documentId, name: doc.name, chunks: chunks.length });
      DocumentExtractionSvc.emit(doc, "document:ready", "READY", { pageCount: pages.length, category: savedCategory, folderId });

      if (doc.caseId) {
        // Best-effort — must never bubble into the outer catch and flip an already-READY
        // document back to FAILED just because the audit-log insert failed.
        await OrganizationRepo.writeAudit({
          caseId: doc.caseId,
          action: "document.ready",
          payload: { id: documentId, name: doc.name },
        }).catch((auditErr) => {
          logger.warn("Failed to write document.ready audit event", { auditErr, documentId });
        });

        const { scheduleCasePostExtraction } = await import("../queues/case-post-extraction");
        scheduleCasePostExtraction(doc.caseId, doc.userId);
        // The client document graph (ilovelawyer-graphify); client cases only, fire-and-forget.
        GraphifyEventsSvc.documentReady(documentId, doc.caseId);
        // The client is told their evidence was read (client cases only; batched per case, never throws).
        void ClientJobNoticesSvc.evidenceRead(doc.caseId);
      }
      // A video is READY on its transcript; gpt-6.3-astra's analysis of the picture is queued now
      // and goes on top of the text when it's done (VideoAnalysisSvc). Never for KR, like photos.
      // Never throws.
      // The timed transcript is masked the same way as the indexed one.
      if (isMedia) {
        void VideoAnalysisSvc.enqueueForDocument(doc, tenantCode, undefined, timedTranscript ? maskResidentNumbers(timedTranscript, tenantCode) : null);
      }
    } catch (err) {
      logger.error("Document extraction failed", { err, documentId });
      if (partialChunksWritten) {
        await DocumentChunkRepo.deleteByDocument(documentId).catch((cleanupErr) => {
          logger.error("Failed to delete partial chunks after extraction error", { cleanupErr, documentId });
        });
      }
      // A rate limit is transient, and so is OpenAI running out of credits or refusing the key
      // (EmbeddingUnavailableError) once someone tops up or fixes it — leave PENDING so the sweep
      // embeds it later instead of permanently skipping RAG for this document.
      const ragStatus = isRateLimit(err) || isEmbeddingUnavailable(err) ? "PENDING" : "FAILED";
      await DocumentExtractionSvc.setStatus(
        documentId,
        ragStatus,
        ragStatus === "PENDING" ? "document:retrying" : "document:failed",
        failureReason,
      ).catch((updateErr) => {
        // P2025: the document was deleted (or its user/org cascaded away) while extraction
        // was still in flight — expected race with delete, not a real failure to surface.
        if (updateErr instanceof Prisma.PrismaClientKnownRequestError && updateErr.code === "P2025") {
          logger.info("Skipped ragStatus update: document no longer exists", { documentId, ragStatus });
          return;
        }
        logger.error("Failed to update ragStatus after extraction error", { updateErr, documentId, ragStatus });
      });
    }
  }
}
