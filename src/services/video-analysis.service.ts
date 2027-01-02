import { randomUUID } from "crypto";
import { hostname } from "os";
import { type Prisma, VideoAnalysisJob, VideoAnalysisSegment, VideoAnalysisStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { sendMessage } from "../lib/sqs";
import { emitToUser, type VideoProgressPayload } from "../lib/socket";
import { VIDEO_ANALYSIS_FOR, VIDEO_ANALYSIS_QUEUE_URL, VIDEO_ORG_MONTHLY_CAP_ENABLED, VIDEO_TENANT_MONTHLY_LIMIT_USD, VIDEO_USER_MONTHLY_LIMIT_USD } from "../config";
import {
  VIDEO_BIG_COST_USD,
  VIDEO_CUT_MAX_ATTEMPTS,
  VIDEO_CUT_POLL_MS,
  VIDEO_CUT_WAIT_MAX_MS,
  VIDEO_FRAME_FPS,
  VIDEO_FRAME_QUALITY,
  VIDEO_MEDIA_MAX_FRAMES,
  VIDEO_MEDIA_URL_TTL_S,
  VIDEO_COST_PER_MINUTE_USD,
  VIDEO_DOCUMENT_EXTENSIONS,
  VIDEO_DOCUMENT_MIME_TYPES,
  VIDEO_HOLD_REASONS,
  VIDEO_MONTHLY_HOLD_REASONS,
  VIDEO_JOB_LEASE_MS,
  VIDEO_MAX_ATTEMPTS,
  VIDEO_MODEL,
  VIDEO_RETRY_DELAYS_S,
  VIDEO_SEGMENT_CONCURRENCY,
  VIDEO_SEGMENT_OVERLAP_SECONDS,
  VIDEO_SEGMENT_SECONDS,
} from "../constants";
import VideoAnalysisRepo, { remainingEstimateUsd, type VideoDocument } from "../repositories/video-analysis.repository";
import DocumentChunkRepo, { type NewChunk } from "../repositories/document-chunk.repository";
import { getPresignedGetUrl, listS3Objects, s3UriForKey } from "../utils/s3";
import { registerTurnDocuments } from "./case-document-callback-scope.service";
import { createMediaConvertJob, getMediaConvertJob, isMediaConvertConfigured, segmentJobSettings } from "../lib/mediaconvert";
import { UnreadableVideoError, formatClock, planSegments, probeS3Video } from "../utils/video-split";
import { analyzeVideoSegment, finalVideoAnalysis, mediaBody, type SegmentMedia, type VideoCallResult, type VideoUsageOwner } from "../utils/chat-wonder-video";
import { maskForAi } from "../utils/personal-number-mask";
import { chunkPages } from "../utils/chunking";
import { embedTextsOrDefer } from "../utils/embedding-defer";
import logger from "../utils/logger";
import LlmUsageSvc from "./llm-usage.service";
import ConsentSvc from "./consent.service";
import TenantSettingSvc from "./tenant-setting.service";
import CaseSvc from "./case.service";
import CaseAreaSvc from "./case-area.service";

/** What one run of a job came to, for the queue to act on. */
export type VideoRunOutcome =
  /** Finished (or nothing to do): delete the message. */
  | { kind: "done" }
  /** Held as PENDING (consent, big video, monthly cap): delete the message; whatever lifts the
   * hold queues it again. */
  | { kind: "held"; reason: string }
  /** The job or document no longer exists, or isn't ready to be analyzed: delete the message. */
  | { kind: "gone" }
  /** Try again in `inSeconds`: hide the message that long (RETRY_WAIT, or waiting on the transcript). */
  | { kind: "retry"; inSeconds: number }
  /** Failed for good, or too many times: move the message to the dead-letter queue. */
  | { kind: "dead_letter"; reason: string }
  /** Another worker holds the job: look again later. */
  | { kind: "busy" }
  /** The message is nearing SQS's 12-hour limit: send the job on a fresh message, delete this one. */
  | { kind: "handoff" };

export interface VideoRunContext {
  /** True once the message should be handed to a fresh one (VIDEO_MESSAGE_HANDOFF_AFTER_MS). */
  shouldHandOff(): boolean;
}

const WORKER_ID = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;
/** Cap on how much transcript the final analysis is sent. */
const FINAL_TRANSCRIPT_MAX_CHARS = 200_000;
const EMBED_BATCH = 100;
/** How long to wait for a transcript that is still being indexed. Not counted as an attempt. */
const TRANSCRIPT_WAIT_S = 60;
/** A video a picture can be analyzed in (mp4, webm, mov, avi, mkv). Audio-only media isn't. */
export function isVideoDocument(mimeType?: string | null, filename?: string | null): boolean {
  if (mimeType && VIDEO_DOCUMENT_MIME_TYPES.includes(mimeType)) return true;
  const ext = filename?.split(".").pop()?.toLowerCase();
  return !!ext && VIDEO_DOCUMENT_EXTENSIONS.includes(ext);
}

/** Rough cost of analyzing a video this long (an estimate, checked against the ledger). */
export function estimateVideoCostUsd(durationSec: number): number {
  return Math.round((durationSec / 60) * VIDEO_COST_PER_MINUTE_USD * 100) / 100;
}

/** Whether a video is "big": analyzed only where the tenant allows big videos. */
export function isBigVideo(estimatedCostUsd: number): boolean {
  return estimatedCostUsd > VIDEO_BIG_COST_USD;
}

/** The wait after failed attempt number `attempt` (1-based), at least what chat-wonder asked for. */
export function retryDelaySeconds(attempt: number, retryAfterS: number | null): number {
  const planned = VIDEO_RETRY_DELAYS_S[Math.min(attempt, VIDEO_RETRY_DELAYS_S.length) - 1] ?? VIDEO_RETRY_DELAYS_S[0];
  return Math.max(planned, retryAfterS ?? 0);
}

export function monthStartUtc(now = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

/** Text a finished segment is indexed as, until the final analysis replaces it at the top. A part
 * made on chat-wonder's Bedrock backup says so (its timeline also starts with a note). */
export function segmentPageText(
  seg: Pick<VideoAnalysisSegment, "segmentIndex" | "startSec" | "endSec"> & { provider?: string | null },
  segmentCount: number,
  timeline: string,
): string {
  const made = seg.provider === "bedrock" ? "gpt-6.3-astra on the Bedrock backup, from still frames and the transcript" : "gpt-6.3-astra";
  return `[Video segment ${seg.segmentIndex + 1} of ${segmentCount}, ${formatClock(seg.startSec)} to ${formatClock(seg.endSec)}: an AI-generated timeline of what is seen and heard (${made}); it may be imperfect]\n\n${timeline}`;
}

const LINE_TIME = /^\s*\[(?:(\d{1,2}):)?(\d{1,2}):(\d{2})(?:\.\d+)?\]/;

/** The lines of a timed transcript ("[hh:mm:ss] ..." in the full video) from a few seconds before
 * `startSec` to `endSec`: what one part is sent. */
export function transcriptLinesBetween(timed: string | null | undefined, startSec: number, endSec: number): string {
  if (!timed) return "";
  return timed
    .split("\n")
    .filter((line) => {
      const m = LINE_TIME.exec(line);
      if (!m) return false;
      const at = Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      return at >= startSec - 3 && at <= endSec;
    })
    .join("\n");
}

/** The analysis and timelines that go in front of the transcript, in reading order. */
export function prefixPages(analysisText: string | null, segments: (Pick<VideoAnalysisSegment, "segmentIndex" | "startSec" | "endSec" | "timeline"> & { provider?: string | null })[]) {
  const pages: { pageNumber: number; text: string }[] = [];
  if (analysisText) {
    pages.push({
      pageNumber: 1,
      text: `[AI-generated analysis of this video (gpt-6.3-astra). It states what the video shows and draws no conclusions on fault or liability; it may be imperfect. The timelines of each part follow it, then the audio transcript.]\n\n${analysisText}`,
    });
  }
  for (const seg of segments) {
    if (seg.timeline) pages.push({ pageNumber: 1, text: segmentPageText(seg, segments.length, seg.timeline) });
  }
  return pages;
}

async function embedPages(documentId: string, pages: { pageNumber: number; text: string }[]): Promise<NewChunk[]> {
  if (!pages.length) return [];
  const chunks = chunkPages(pages);
  const rows: NewChunk[] = [];
  // While OpenAI embeddings are unavailable the chunks are saved without vectors (keyword search
  // still finds them) and the embedding backfill adds them later, as for any document.
  const deferred = { embeddings: false };
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    const embeddings = await embedTextsOrDefer(batch.map((c) => c.text), deferred);
    batch.forEach((c, j) =>
      rows.push({ caseDocumentId: documentId, chunkIndex: 0, chunkText: c.text, charCount: c.text.length, embedding: embeddings?.[j] ?? null, pageNumber: c.pageNumber }),
    );
  }
  return rows;
}

function tenantOf(doc: VideoDocument): string | null {
  return doc.organization?.tenantId ?? doc.user?.tenantId ?? null;
}

function tenantCodeOf(doc: VideoDocument): string | null {
  return doc.organization?.tenant?.code ?? doc.user?.tenant?.code ?? null;
}

function ownerOf(doc: VideoDocument): VideoUsageOwner {
  return { userId: doc.userId, organizationId: doc.organizationId, caseId: doc.caseId, consultationId: doc.consultationId, tenantId: tenantOf(doc) };
}

/** Where MediaConvert writes one segment: the MP4, the still frames and the sound. */
export function segmentKeys(documentId: string, index: number) {
  const dir = `video-segments/${documentId}/${index}`;
  return {
    video: `${dir}.mp4`,
    videoBase: dir,
    framesBase: `${dir}/frames/frame`,
    /** Frames are `<framesPrefix><7 digits>.jpg`. */
    framesPrefix: `${dir}/frames/frame.`,
    audio: `${dir}/audio.m4a`,
    audioBase: `${dir}/audio`,
    /** The small copy with sound for Pegasus on chat-wonder's Bedrock backup. */
    small: `${dir}/small.mp4`,
    smallBase: `${dir}/small`,
  };
}

/** The numbers of the frame files MediaConvert wrote under a prefix: how many, and the first. */
export function frameRange(keys: string[], framesPrefix: string): { first: number; count: number } {
  const numbers = keys
    .filter((k) => k.startsWith(framesPrefix) && k.endsWith(".jpg"))
    .map((k) => Number(k.slice(framesPrefix.length, -4)))
    .filter((n) => Number.isInteger(n) && n >= 0)
    .sort((a, b) => a - b);
  return { first: numbers[0] ?? 0, count: numbers.length };
}

/** What chat-wonder is told about one segment's frames and sound (it fetches them through the
 * media route, as presigned links), with the segment's lines of the timed transcript and any sound
 * notes, for its Bedrock backup. Text for the model is masked (maskForAi) as it leaves. */
export function segmentMedia(
  doc: { id: string },
  job: Pick<VideoAnalysisJob, "hasAudio"> & { timedTranscript?: string | null },
  seg: Pick<VideoAnalysisSegment, "segmentIndex" | "startSec" | "endSec" | "frameCount"> & { soundNotes?: string | null },
  tenantCode?: string | null,
): SegmentMedia {
  return {
    caseDocumentId: doc.id,
    segmentIndex: seg.segmentIndex,
    startSec: seg.startSec,
    endSec: seg.endSec,
    frameCount: seg.frameCount,
    fps: VIDEO_FRAME_FPS,
    hasAudio: !!job.hasAudio,
    timedTranscript: maskForAi(transcriptLinesBetween(job.timedTranscript, seg.startSec, seg.endSec), tenantCode),
    soundNotes: seg.soundNotes ?? null,
  };
}

/** The frames of a segment that fall between `fromSec` and `toSec` (seconds in the full video,
 * clamped to the segment), at most `max` of them, evenly spread when there are more. */
export function framesInRange(
  seg: Pick<VideoAnalysisSegment, "startSec" | "endSec" | "frameCount" | "frameFirstIndex">,
  fps: number,
  fromSec: number,
  toSec: number,
  max: number,
): { number: number; atSec: number }[] {
  const from = Math.max(fromSec, seg.startSec);
  const to = Math.min(toSec, seg.endSec);
  if (!(to >= from) || seg.frameCount <= 0) return [];
  const firstOffset = Math.max(0, Math.ceil((from - seg.startSec) * fps - 1e-9));
  const lastOffset = Math.min(seg.frameCount - 1, Math.floor((to - seg.startSec) * fps + 1e-9));
  if (lastOffset < firstOffset) return [];
  const total = lastOffset - firstOffset + 1;
  const step = total > max ? total / max : 1;
  const picked: { number: number; atSec: number }[] = [];
  for (let i = 0; i < Math.min(total, max); i += 1) {
    const offset = firstOffset + Math.floor(i * step);
    picked.push({ number: seg.frameFirstIndex + offset, atSec: Math.round((seg.startSec + offset / fps) * 1000) / 1000 });
  }
  return picked;
}

/** Whether `spent` plus this video's remaining estimate goes over `limitUsd` (0 = no limit). */
export function overMonthlyLimit(spent: number, remaining: number, limitUsd: number): boolean {
  return limitUsd > 0 && spent + remaining > limitUsd;
}

function emitProgress(doc: VideoDocument, job: Pick<VideoAnalysisJob, "status" | "segmentsDone" | "segmentCount" | "nextAttemptAt" | "holdReason">, extra: Partial<VideoProgressPayload> = {}) {
  try {
    const payload: VideoProgressPayload = {
      documentId: doc.id,
      caseId: doc.caseId,
      consultationId: doc.consultationId,
      status: job.status,
      stage: "segments",
      segmentsDone: job.segmentsDone,
      segmentCount: job.segmentCount,
      nextAttemptAt: job.nextAttemptAt ? job.nextAttemptAt.toISOString() : null,
      holdReason: job.holdReason,
      ...extra,
    };
    emitToUser(doc.userId, "document:video-progress", payload);
  } catch (err) {
    logger.warn("Video analysis: progress event failed", { err, documentId: doc.id });
  }
}

export default class VideoAnalysisSvc {
  /** Seam for the spec: whether MEDIACONVERT_ROLE_ARN is set. */
  static mediaConvertConfigured = isMediaConvertConfigured;

  /** Queues every job held because the owner hadn't consented to AI processing, once they do
   * (ConsentSvc.set). Their transcripts are already READY, so extraction won't queue them again. */
  static async releaseHeldForUser(userId: string, queueUrl = VIDEO_ANALYSIS_QUEUE_URL): Promise<number> {
    const held = await VideoAnalysisRepo.findHeldForUser(userId, VIDEO_HOLD_REASONS.consent);
    await VideoAnalysisRepo.clearHold(held.map((j) => j.id));
    for (const job of held) {
      if (queueUrl) await sendMessage(queueUrl, job.documentId).catch((err) => logger.error("Video analysis: could not queue a released job", { err, documentId: job.documentId }));
    }
    return held.length;
  }

  /** Whether a video uploaded by an account with this role is analyzed (VIDEO_ANALYSIS_FOR). */
  static analyzesUploadsOf(role: string | null | undefined, forWhom: "lawyers" | "everyone" = VIDEO_ANALYSIS_FOR): boolean {
    return forWhom === "everyone" || role === "LAWYER" || role === "ADMIN";
  }

  /** Called once a document's transcript is indexed (DocumentExtractionSvc): queues the video's
   * analysis. Never throws. KR videos are transcribed only, never analyzed, the same as photos. */
  static async enqueueForDocument(
    doc: { id: string; mimeType?: string | null; name: string },
    tenantCode: string | null | undefined,
    queueUrl = VIDEO_ANALYSIS_QUEUE_URL,
    /** The new transcript with a time on every line, already masked, kept on the job. */
    timedTranscript?: string | null,
  ): Promise<void> {
    try {
      // Off until MediaConvert is set up: it cuts the segments, and nothing is cut on this server.
      if (!queueUrl || !VideoAnalysisSvc.mediaConvertConfigured() || tenantCode === "KR" || !isVideoDocument(doc.mimeType, doc.name)) return;
      await VideoAnalysisRepo.upsertForDocument(doc.id, timedTranscript);
      await sendMessage(queueUrl, doc.id);
    } catch (err) {
      // The stale-job sweep (VideoAnalysisQueue) sends it again if the job row was written.
      logger.error("Video analysis: could not queue the video", { err, documentId: doc.id });
    }
  }

  /** Queues every job a tenant was holding for `holdReason` (the Allow big videos button). */
  static async releaseHeld(tenantId: string, holdReason: string): Promise<number> {
    const held = await VideoAnalysisRepo.findHeld(tenantId, holdReason);
    await VideoAnalysisRepo.clearHold(held.map((j) => j.id));
    for (const job of held) {
      if (VIDEO_ANALYSIS_QUEUE_URL) await sendMessage(VIDEO_ANALYSIS_QUEUE_URL, job.documentId).catch((err) => logger.error("Video analysis: could not queue a released job", { err, documentId: job.documentId }));
    }
    if (held.length) logger.info("Video analysis: released held jobs", { tenantId, holdReason, count: held.length });
    return held.length;
  }

  /** Moves a DEAD_LETTER job back onto the queue (after the cause is fixed). It resumes from its
   * first unfinished segment. */
  static async redrive(jobId: string) {
    const job = await VideoAnalysisRepo.findById(jobId);
    if (!job) return null;
    const updated = await VideoAnalysisRepo.update(jobId, { status: VideoAnalysisStatus.PENDING, attempts: 0, nextAttemptAt: null, holdReason: null });
    // A cut that failed its tries (a missing permission, say) is tried afresh once it's fixed.
    await VideoAnalysisRepo.resetFailedCuts(jobId);
    if (VIDEO_ANALYSIS_QUEUE_URL) await sendMessage(VIDEO_ANALYSIS_QUEUE_URL, job.documentId);
    return updated;
  }

  static async listForAdmin(page: number, pageSize: number, status?: VideoAnalysisStatus) {
    const { rows, total } = await VideoAnalysisRepo.listForAdmin(pageSize, (page - 1) * pageSize, status);
    return {
      rows: rows.map(({ document, ...job }) => ({
        ...job,
        documentName: document.name,
        caseId: document.caseId,
        organizationName: document.organization?.name ?? null,
        ownerEmail: document.user?.email ?? null,
        tenantCode: document.organization?.tenant?.code ?? document.user?.tenant?.code ?? null,
      })),
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      bigVideoCostUsd: VIDEO_BIG_COST_USD,
      costPerMinuteUsd: VIDEO_COST_PER_MINUTE_USD,
    };
  }

  /** What the chat tool (analyze_case_video, through chat-wonder) is given: each segment's time
   * range, timeline and frame count; the frames themselves come through the media route. */
  static async segmentsForChat(documentId: string) {
    const job = await VideoAnalysisRepo.findByDocument(documentId);
    if (!job) return { status: null, analysisReady: false, segments: [] };
    const segments = await VideoAnalysisRepo.listSegments(job.id);
    return {
      status: job.status,
      analysisReady: job.status === VideoAnalysisStatus.DONE,
      model: VIDEO_MODEL,
      // Each finished segment's frames and sound, for a closer look: chat-wonder reads the frames
      // for the range a question is about, and never a video file.
      segments: segments.map((s) => ({
        index: s.segmentIndex,
        startSec: s.startSec,
        endSec: s.endSec,
        timeline: s.timeline,
        ...(s.cutReady ? { media: mediaBody(segmentMedia({ id: documentId }, job, s)) } : {}),
      })),
    };
  }

  /** GET .../video-segments/:segmentIndex/media: the frames of one segment between `fromSec` and
   * `toSec` (seconds in the full video) and the segment's sound, each as a short-lived presigned
   * GET link, the way the API hands out every file. Null when the segment isn't cut yet. */
  static async mediaForRange(documentId: string, segmentIndex: number, fromSec: number, toSec: number) {
    const job = await VideoAnalysisRepo.findByDocument(documentId);
    if (!job) return null;
    const seg = (await VideoAnalysisRepo.listSegments(job.id)).find((s) => s.segmentIndex === segmentIndex);
    if (!seg || !seg.cutReady) return null;
    const keys = segmentKeys(documentId, segmentIndex);
    const picked = framesInRange(seg, VIDEO_FRAME_FPS, fromSec, toSec, VIDEO_MEDIA_MAX_FRAMES);
    const frames = await Promise.all(
      picked.map(async (f) => ({ atSec: f.atSec, url: await getPresignedGetUrl(`${keys.framesPrefix}${String(f.number).padStart(7, "0")}.jpg`, VIDEO_MEDIA_URL_TTL_S) })),
    );
    return {
      segmentIndex,
      startSec: seg.startSec,
      endSec: seg.endSec,
      fps: VIDEO_FRAME_FPS,
      frames,
      audioUrl: job.hasAudio ? await getPresignedGetUrl(keys.audio, VIDEO_MEDIA_URL_TTL_S) : null,
      // The small copy MediaConvert writes for a video with sound, for Pegasus on the Bedrock backup.
      smallVideoUrl: job.hasAudio ? await getPresignedGetUrl(keys.small, VIDEO_MEDIA_URL_TTL_S) : null,
      expiresInS: VIDEO_MEDIA_URL_TTL_S,
    };
  }

  /** One pass at a video's job, holding its lease. The queue acts on the outcome. */
  static async run(documentId: string, ctx: VideoRunContext): Promise<VideoRunOutcome> {
    const job = await VideoAnalysisRepo.findByDocument(documentId);
    if (!job) return { kind: "gone" };

    const now = new Date();
    if (job.status === VideoAnalysisStatus.RETRY_WAIT && job.nextAttemptAt && job.nextAttemptAt > now) {
      return { kind: "retry", inSeconds: Math.ceil((job.nextAttemptAt.getTime() - now.getTime()) / 1000) };
    }
    // Each run holds the lease under its own name: two copies of the same message reaching one
    // process (the stale sweep sends one again) must not both run the video and pay twice.
    const leaseOwner = `${WORKER_ID}:${randomUUID().slice(0, 8)}`;
    if (!(await VideoAnalysisRepo.acquireLease(job.id, leaseOwner, new Date(now.getTime() + VIDEO_JOB_LEASE_MS), now))) return { kind: "busy" };

    // chat-wonder fetches this video's frames back through the media route while a call runs, and
    // that route answers only for documents handed to chat-wonder recently: keep this one handed.
    await registerTurnDocuments([documentId]);
    const heartbeat = setInterval(() => {
      VideoAnalysisRepo.renewLease(job.id, leaseOwner, new Date(Date.now() + VIDEO_JOB_LEASE_MS)).catch(() => {});
      void registerTurnDocuments([documentId]);
    }, VIDEO_JOB_LEASE_MS / 3);
    try {
      // Every gpt-6.3-astra call, and the embeddings, are charged to the document's owner.
      return await LlmUsageSvc.runInDocumentScope(documentId, () => VideoAnalysisSvc.runLeased(job, ctx));
    } catch (err) {
      if (err instanceof UnreadableVideoError) return VideoAnalysisSvc.deadLetter(job.id, null, err.message);
      logger.error("Video analysis: run failed", { err, documentId });
      return VideoAnalysisSvc.failAttempt(job.id, null, (err as Error).message ?? String(err), null);
    } finally {
      clearInterval(heartbeat);
      await VideoAnalysisRepo.releaseLease(job.id, leaseOwner).catch(() => {});
    }
  }

  private static async runLeased(startJob: VideoAnalysisJob, ctx: VideoRunContext): Promise<VideoRunOutcome> {
    let job = startJob;
    const doc = await VideoAnalysisRepo.findDocument(job.documentId);
    if (!doc?.file?.s3Key) return VideoAnalysisSvc.park(job.id, "The video's file is gone");
    const tenantCode = doc.organization?.tenant?.code ?? doc.user?.tenant?.code;
    if (tenantCode === "KR") return VideoAnalysisSvc.park(job.id, "KR videos are transcribed only");
    if (!VideoAnalysisSvc.analyzesUploadsOf(doc.user?.role)) return VideoAnalysisSvc.park(job.id, "Only lawyers' videos are analyzed for now");
    // The analysis goes on top of the transcript: wait for it. A failed transcript is queued
    // again when the document is (extraction calls enqueueForDocument once it is READY).
    if (doc.ragStatus === "PENDING") return { kind: "retry", inSeconds: TRANSCRIPT_WAIT_S };
    // Queued again by extraction (enqueueForDocument) once a new transcript is READY.
    if (doc.ragStatus !== "READY") return VideoAnalysisSvc.park(job.id, "The video's transcript failed");

    if (job.status === VideoAnalysisStatus.DONE) {
      // The transcript was indexed again, which cleared the analysis chunks: put them back.
      if (job.analysisText && job.prefixChunkCount === 0) {
        await VideoAnalysisSvc.writePrefix(job, doc, await VideoAnalysisRepo.listSegments(job.id));
      }
      return { kind: "done" };
    }
    // A dead-lettered job stays stopped. Only the admin re-drive starts it again (redrive sets it
    // PENDING first): any other message (a stale-sweep duplicate, a re-extraction, a release of
    // held jobs) would otherwise pay for a job that failed for good, a corrupt file say, again.
    if (job.status === VideoAnalysisStatus.DEAD_LETTER) return { kind: "done" };

    if (doc.userId && !(await ConsentSvc.mayRunAi(doc.userId))) {
      job = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.PENDING, holdReason: VIDEO_HOLD_REASONS.consent });
      emitProgress(doc, job, { stage: "held" });
      return { kind: "held", reason: VIDEO_HOLD_REASONS.consent };
    }

    // The length and tracks come from the file's header in S3: the video is never downloaded.
    if (job.durationSec == null) {
      const probe = await probeS3Video(doc.file.s3Key);
      if (!probe.hasVideo) {
        job = await VideoAnalysisRepo.update(job.id, {
          status: VideoAnalysisStatus.DONE, durationSec: probe.durationSec, lastError: "The file has no picture to analyze; it is indexed from its audio transcript.", finishedAt: new Date(),
        });
        emitProgress(doc, job, { stage: "done" });
        return { kind: "done" };
      }
      job = await VideoAnalysisRepo.update(job.id, {
        durationSec: probe.durationSec,
        hasAudio: probe.hasAudio,
        videoHeight: probe.videoHeight,
        sourceEtag: probe.etag,
        estimatedCostUsd: estimateVideoCostUsd(probe.durationSec),
      });
    }

    // The budget check and the move to RUNNING happen together, under a lock on the user's and
    // tenant's budget, so jobs that start at the same time count each other.
    const claim = await VideoAnalysisRepo.claimRun(job.id, { userId: doc.userId ?? null, tenantId: tenantOf(doc) }, (running) =>
      VideoAnalysisSvc.holdReasonFor(job, doc, running),
    );
    job = claim.job;
    if (claim.holdReason) {
      logger.info("Video analysis: held", { documentId: doc.id, holdReason: claim.holdReason, estimatedCostUsd: job.estimatedCostUsd });
      emitProgress(doc, job, { stage: "held" });
      return { kind: "held", reason: claim.holdReason };
    }

    if (job.segmentCount === 0) job = await VideoAnalysisSvc.planCuts(job, doc);
    emitProgress(doc, job, { stage: "segments" });

    const segmentsOutcome = await VideoAnalysisSvc.runSegments(job, doc, ctx);
    if (segmentsOutcome) return segmentsOutcome;
    return VideoAnalysisSvc.runFinal(job.id, doc);
  }

  /** Big video in a tenant that doesn't allow them; past the user's or the tenant's monthly limit
   * (in a tenant that doesn't allow big videos); or (once enabled) past the organization's monthly cap. Null when the job may run. A monthly
   * hold ends with the month (releaseMonthlyHolds). */
  /** `running`: what other RUNNING jobs of the same user and tenant still expect to spend, which
   * counts against the monthly limits like money already spent. */
  static async holdReasonFor(job: VideoAnalysisJob, doc: VideoDocument, running = { user: 0, tenant: 0 }): Promise<string | null> {
    const estimate = job.estimatedCostUsd ?? 0;
    const tenantId = tenantOf(doc);
    // A tenant that allows big videos (the admin's testing switch) is also past the user and
    // tenant monthly limits; the organization cap, once enabled, still applies.
    const allowsBig = await TenantSettingSvc.isBigVideosAllowed(tenantId);
    if (isBigVideo(estimate) && !allowsBig) return VIDEO_HOLD_REASONS.bigVideo;

    // What's left of this video: a resumed job has already been charged for its finished parts.
    const remaining = remainingEstimateUsd(job);
    const since = monthStartUtc();
    if (!allowsBig && VIDEO_USER_MONTHLY_LIMIT_USD > 0 && doc.userId) {
      const spent = (await VideoAnalysisRepo.userVideoSpendSince(doc.userId, since)) + running.user;
      if (overMonthlyLimit(spent, remaining, VIDEO_USER_MONTHLY_LIMIT_USD)) return VIDEO_HOLD_REASONS.userMonthlyLimit;
    }
    if (!allowsBig && VIDEO_TENANT_MONTHLY_LIMIT_USD > 0 && tenantId) {
      const spent = (await VideoAnalysisRepo.tenantVideoSpendSince(tenantId, since)) + running.tenant;
      if (overMonthlyLimit(spent, remaining, VIDEO_TENANT_MONTHLY_LIMIT_USD)) return VIDEO_HOLD_REASONS.tenantMonthlyLimit;
    }

    const cap = doc.organization?.videoMonthlyCapUsd;
    if (VIDEO_ORG_MONTHLY_CAP_ENABLED && doc.organizationId && cap != null) {
      const spent = await VideoAnalysisRepo.orgVideoSpendSince(doc.organizationId, since);
      if (overMonthlyLimit(spent, remaining, cap)) return VIDEO_HOLD_REASONS.orgMonthlyCap;
    }
    return null;
  }

  /** Re-queues jobs a monthly limit held in an earlier month (the queue's sweep). Each is checked
   * again when it runs, so one still over this month's limit is held again. */
  static async releaseMonthlyHolds(now = new Date(), queueUrl = VIDEO_ANALYSIS_QUEUE_URL): Promise<number> {
    if (!queueUrl) return 0;
    const held = await VideoAnalysisRepo.findMonthlyHeldBefore(VIDEO_MONTHLY_HOLD_REASONS, monthStartUtc(now));
    await VideoAnalysisRepo.clearHold(held.map((j) => j.id));
    for (const job of held) {
      await sendMessage(queueUrl, job.documentId).catch((err) => logger.error("Video analysis: could not queue a released job", { err, documentId: job.documentId }));
    }
    return held.length;
  }

  /** A video's analysis status for the apps (GET .../documents/:documentId/video-analysis), so it
   * survives a reload: the socket event is lost when the extraction worker runs the job. */
  static async statusForDocument(documentId: string) {
    const job = await VideoAnalysisRepo.findByDocument(documentId);
    if (!job) return { documentId, status: null };
    return {
      documentId,
      status: job.status,
      holdReason: job.status === VideoAnalysisStatus.PENDING ? job.holdReason : null,
      segmentsDone: job.segmentsDone,
      segmentCount: job.segmentCount,
      nextAttemptAt: job.nextAttemptAt ? job.nextAttemptAt.toISOString() : null,
      analysisReady: job.status === VideoAnalysisStatus.DONE && !!job.analysisText,
      // The analysis of the whole video, for the lawyer app's "Video analysed" view.
      analysis: job.status === VideoAnalysisStatus.DONE ? job.analysisText ?? null : null,
      finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
      failed: job.status === VideoAnalysisStatus.DEAD_LETTER,
    };
  }

  /** Plans the overlapping segments, writes a row for each, and has MediaConvert cut each one
   * from the original in S3 into video-segments/<documentId>/<index>: an H.264/AAC MP4, still
   * frames (VIDEO_FRAME_FPS a second) and its sound. Nothing is downloaded: MediaConvert reads and
   * writes S3 itself. */
  private static async planCuts(job: VideoAnalysisJob, doc: VideoDocument): Promise<VideoAnalysisJob> {
    const planned = planSegments(job.durationSec ?? 0, VIDEO_SEGMENT_SECONDS, VIDEO_SEGMENT_OVERLAP_SECONDS);
    await VideoAnalysisRepo.createSegments(
      job.id,
      planned.map((p) => ({ segmentIndex: p.index, startSec: p.startSec, endSec: p.endSec, s3Key: segmentKeys(doc.id, p.index).video })),
    );
    const updated = await VideoAnalysisRepo.update(job.id, {});
    for (const seg of await VideoAnalysisRepo.listSegments(job.id)) await VideoAnalysisSvc.submitCut(updated, doc, seg);
    logger.info("Video analysis: segments sent to MediaConvert", { documentId: doc.id, segments: planned.length, durationSec: job.durationSec });
    return updated;
  }

  /** Has MediaConvert cut one segment (again, after a failed cut). The request token is per
   * attempt, so a repeated call never starts a second paid job for the same attempt. */
  private static async submitCut(job: VideoAnalysisJob, doc: VideoDocument, seg: VideoAnalysisSegment): Promise<VideoAnalysisSegment> {
    if (!doc.file?.s3Key) throw new Error("The video's file is gone");
    const attempt = seg.cutAttempts + 1;
    const last = seg.segmentIndex === job.segmentCount - 1;
    const keys = segmentKeys(doc.id, seg.segmentIndex);
    const cutJobId = await createMediaConvertJob(
      segmentJobSettings({
        inputUri: s3UriForKey(doc.file.s3Key),
        startSec: seg.startSec,
        endSec: last ? null : seg.endSec,
        videoUriBase: s3UriForKey(keys.videoBase),
        framesUriBase: s3UriForKey(keys.framesBase),
        audioUriBase: s3UriForKey(keys.audioBase),
        smallUriBase: s3UriForKey(keys.smallBase),
        hasAudio: job.hasAudio ?? false,
        videoHeight: job.videoHeight,
        fps: VIDEO_FRAME_FPS,
        frameQuality: VIDEO_FRAME_QUALITY,
      }),
      `${job.id}:${seg.segmentIndex}:${seg.cutRound}:${attempt}`,
      { documentId: doc.id, videoAnalysisJobId: job.id, segmentIndex: String(seg.segmentIndex) },
    );
    const updated = await VideoAnalysisRepo.updateSegment(seg.id, { cutJobId, cutAttempts: attempt, cutReady: false });
    Object.assign(seg, updated);
    return seg;
  }

  /** Checks MediaConvert on every segment still being cut, marking the finished ones ready and
   * sending a failed cut again. The error when a cut failed VIDEO_CUT_MAX_ATTEMPTS times. */
  private static async refreshCuts(job: VideoAnalysisJob, doc: VideoDocument, segments: VideoAnalysisSegment[]): Promise<string | null> {
    for (const seg of segments) {
      if (seg.cutReady || seg.timeline) continue;
      if (!seg.cutJobId) {
        await VideoAnalysisSvc.submitCut(job, doc, seg);
        continue;
      }
      const cut = await getMediaConvertJob(seg.cutJobId);
      let failed = cut.status === "ERROR" || cut.status === "CANCELED" ? cut.error ?? cut.status : null;
      if (cut.status === "COMPLETE") {
        // The frames are what the model reads: count them once, from S3's own listing.
        const prefix = segmentKeys(doc.id, seg.segmentIndex).framesPrefix;
        const frames = frameRange((await VideoAnalysisSvc.listKeys(prefix)).map((o) => o.key), prefix);
        if (frames.count > 0) {
          Object.assign(seg, await VideoAnalysisRepo.updateSegment(seg.id, { cutReady: true, frameCount: frames.count, frameFirstIndex: frames.first }));
        } else {
          failed = "MediaConvert finished but saved no frames";
        }
      }
      if (failed) {
        const cutError = failed;
        logger.warn("Video analysis: a segment cut failed", { documentId: doc.id, segmentIndex: seg.segmentIndex, attempt: seg.cutAttempts, error: cutError });
        if (seg.cutAttempts >= VIDEO_CUT_MAX_ATTEMPTS) {
          return `MediaConvert could not cut segment ${seg.segmentIndex + 1} after ${seg.cutAttempts} tries: ${cutError}`;
        }
        await VideoAnalysisSvc.submitCut(job, doc, seg);
      }
    }
    return null;
  }

  /** Analyzes each segment as MediaConvert finishes cutting it, VIDEO_SEGMENT_CONCURRENCY at a time,
   * saving and indexing each as it finishes. Null when all are done; otherwise what the queue
   * should do. */
  private static async runSegments(job: VideoAnalysisJob, doc: VideoDocument, ctx: VideoRunContext): Promise<VideoRunOutcome | null> {
    const segments = await VideoAnalysisRepo.listSegments(job.id);
    let lastProgress = Date.now();
    for (;;) {
      if (ctx.shouldHandOff()) return { kind: "handoff" };
      const cutError = await VideoAnalysisSvc.refreshCuts(job, doc, segments);
      if (cutError) return VideoAnalysisSvc.deadLetter(job.id, doc, cutError);
      if (segments.every((s) => s.timeline)) return null;

      const ready = segments.filter((s) => s.cutReady && !s.timeline);
      if (ready.length) {
        const outcome = await VideoAnalysisSvc.analyzeSegments(job, doc, segments, ready, ctx);
        if (outcome) return outcome;
        lastProgress = Date.now();
        continue;
      }
      // Waiting on MediaConvert. A cut that takes this long lets the message go; the job is
      // looked at again later, from where it is, without counting an attempt.
      if (Date.now() - lastProgress > VIDEO_CUT_WAIT_MAX_MS) return { kind: "retry", inSeconds: 300 };
      await new Promise((resolve) => setTimeout(resolve, VideoAnalysisSvc.cutPollMs));
    }
  }

  /** Seam for the spec: how long a run waits between checks on MediaConvert. */
  static cutPollMs = VIDEO_CUT_POLL_MS;
  /** Seam for the spec: S3's listing of a prefix. */
  static listKeys = listS3Objects;

  /** Sends `ready` segments to the model. Null when they all finished; otherwise the outcome. */
  private static async analyzeSegments(
    job: VideoAnalysisJob,
    doc: VideoDocument,
    segments: VideoAnalysisSegment[],
    ready: VideoAnalysisSegment[],
    ctx: VideoRunContext,
  ): Promise<VideoRunOutcome | null> {
    const pending = ready;
    const owner = ownerOf(doc);
    let failure: { permanent: boolean; retryAfterS: number | null; error: string } | null = null;
    let handoff = false;
    let consentWithdrawn = false;
    let next = 0;

    const worker = async () => {
      while (!failure && !handoff && !consentWithdrawn) {
        if (ctx.shouldHandOff()) {
          handoff = true;
          return;
        }
        const seg = pending[next++];
        if (!seg) return;
        try {
          if (!(await analyzeOne(seg))) return;
        } catch (err) {
          // Caught here, not by Promise.all: the run must wait for the other parts still being
          // analyzed before it lets the lease go, or a retry would pay for them again.
          logger.error("Video analysis: a segment failed", { err, documentId: doc.id, segmentIndex: seg.segmentIndex });
          failure ??= { permanent: false, retryAfterS: null, error: (err as Error).message ?? String(err) };
        }
      }
    };
    /** One part. False when consent was withdrawn. */
    const analyzeOne = async (seg: VideoAnalysisSegment): Promise<boolean> => {
      // Consent can be withdrawn mid-run: no further part of the video goes to the model then.
      if (doc.userId && !(await ConsentSvc.mayRunAi(doc.userId))) {
        consentWithdrawn = true;
        return false;
      }
      const result = await analyzeVideoSegment(
        {
          media: segmentMedia(doc, job, seg, tenantCodeOf(doc)),
          index: seg.segmentIndex,
          startSec: seg.startSec,
          endSec: seg.endSec,
          filename: doc.name,
          idempotencyKey: `${job.id}:${seg.segmentIndex}`,
        },
        owner,
      );
      await VideoAnalysisRepo.addTotals(job.id, result.totals, seg.id);
      if (result.status === "ok" && result.value) {
        const made = result.value;
        const updated = await VideoAnalysisRepo.finishSegment(job.id, seg.id, made.timeline, {
          provider: made.provider,
          hasSoundNotes: made.hasSoundNotes,
          soundNotes: made.soundNotes,
        });
        Object.assign(seg, { timeline: made.timeline, provider: made.provider, hasSoundNotes: made.hasSoundNotes, soundNotes: made.soundNotes });
        await VideoAnalysisSvc.appendSegmentChunks(job.id, doc.id, segmentPageText(seg, segments.length, made.timeline));
        emitProgress(doc, updated, {
          stage: "segments",
          segment: { index: seg.segmentIndex, startSec: seg.startSec, endSec: seg.endSec, timeline: made.timeline },
        });
      } else {
        failure ??= { permanent: result.status === "permanent_failure", retryAfterS: result.retryAfterS, error: result.error ?? "segment failed" };
      }
      return true;
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(VIDEO_SEGMENT_CONCURRENCY, pending.length)) }, worker));

    if (consentWithdrawn) {
      const held = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.PENDING, holdReason: VIDEO_HOLD_REASONS.consent });
      emitProgress(doc, held, { stage: "held" });
      return { kind: "held", reason: VIDEO_HOLD_REASONS.consent };
    }

    const settled = failure as { permanent: boolean; retryAfterS: number | null; error: string } | null;
    if (settled) {
      return settled.permanent
        ? VideoAnalysisSvc.deadLetter(job.id, doc, settled.error)
        : VideoAnalysisSvc.failAttempt(job.id, doc, settled.error, settled.retryAfterS);
    }
    if (handoff) return { kind: "handoff" };
    return null;
  }

  /** The analysis of the whole video, from every timeline, the transcript and the case context. */
  private static async runFinal(jobId: string, doc: VideoDocument): Promise<VideoRunOutcome> {
    let job = await VideoAnalysisRepo.update(jobId, {});
    emitProgress(doc, job, { stage: "final" });
    const segments = await VideoAnalysisRepo.listSegments(jobId);
    // Not from a transcript that is being rewritten: wait for it to be READY again.
    const fresh = await VideoAnalysisRepo.findDocument(doc.id);
    if (fresh?.ragStatus !== "READY") return { kind: "retry", inSeconds: TRANSCRIPT_WAIT_S };
    // Written on an earlier run that couldn't put it into the document: write it, don't pay again.
    if (job.analysisText) return VideoAnalysisSvc.finishFinal(job, doc, segments);
    const tenantCode = tenantCodeOf(doc);
    const transcript = maskForAi(await DocumentChunkRepo.findTextFrom(doc.id, job.prefixChunkCount, FINAL_TRANSCRIPT_MAX_CHARS), tenantCode);
    const result: VideoCallResult<string> = await finalVideoAnalysis(
      {
        timelines: segments.map((s) => ({ index: s.segmentIndex, startSec: s.startSec, endSec: s.endSec, timeline: s.timeline ?? "" })),
        transcript,
        caseContext: await VideoAnalysisSvc.caseContext(doc.caseId, tenantCode),
        media: segments.map((s) => segmentMedia(doc, job, s, tenantCode)),
        filename: doc.name,
        idempotencyKey: `${jobId}:final`,
      },
      ownerOf(doc),
    );
    await VideoAnalysisRepo.addTotals(jobId, result.totals);
    if (result.status !== "ok" || !result.value) {
      return result.status === "permanent_failure"
        ? VideoAnalysisSvc.deadLetter(jobId, doc, result.error ?? "final analysis failed")
        : VideoAnalysisSvc.failAttempt(jobId, doc, result.error ?? "final analysis failed", result.retryAfterS);
    }

    job = await VideoAnalysisRepo.update(jobId, { analysisText: result.value });
    return VideoAnalysisSvc.finishFinal(job, doc, segments);
  }

  /** Puts the final analysis on top of the document and marks the job DONE, only once it is in
   * the document: if the transcript is being rewritten at that moment, the job waits and tries
   * the write again (its analysisText is kept, so nothing is paid twice). */
  private static async finishFinal(job: VideoAnalysisJob, doc: VideoDocument, segments: VideoAnalysisSegment[]): Promise<VideoRunOutcome> {
    if (!(await VideoAnalysisSvc.writePrefix(job, doc, segments))) return { kind: "retry", inSeconds: TRANSCRIPT_WAIT_S };
    job = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.DONE, finishedAt: new Date(), lastError: null, nextAttemptAt: null });
    logger.info("Video analysis: done", { documentId: doc.id, segments: segments.length, costUsd: job.costUsd, estimatedCostUsd: job.estimatedCostUsd });
    emitProgress(doc, job, { stage: "done" });
    return { kind: "done" };
  }

  private static async caseContext(caseId: string | null, tenantCode: string | null): Promise<string> {
    if (!caseId) return "";
    try {
      const record = await VideoAnalysisRepo.findCaseForContext(caseId);
      if (!record) return "";
      const areaNames = record.caseAreas.length ? (await CaseAreaSvc.refsOf(record.caseAreas)).map((a) => a.name) : [];
      return CaseSvc.formatForAiContext(record, areaNames, tenantCode);
    } catch (err) {
      logger.warn("Video analysis: could not build the case context", { err, caseId });
      return "";
    }
  }

  /** Indexes one finished segment's timeline at the end of the analysis chunks, ahead of the
   * transcript, so the chat can answer about it while the rest is running. */
  /** Whether the document's transcript is in place (READY), read under a share lock so extraction
   * can't start rewriting it until this transaction ends. While it is being rewritten, nothing is
   * spliced in: the transcript's later rounds are written at fixed positions outside any lock.
   * The timeline is kept on its segment row, and the final pass writes every timeline. */
  private static async transcriptReady(documentId: string, tx: Prisma.TransactionClient): Promise<boolean> {
    const [row] = await tx.$queryRaw<{ ragStatus: string }[]>`SELECT "ragStatus" FROM "Document" WHERE id = ${documentId} FOR SHARE`;
    return row?.ragStatus === "READY";
  }

  private static async appendSegmentChunks(jobId: string, documentId: string, text: string) {
    const rows = await embedPages(documentId, [{ pageNumber: 1, text }]);
    await prisma.$transaction(async (tx) => {
      if (!(await VideoAnalysisSvc.transcriptReady(documentId, tx))) return;
      const [locked] = await tx.$queryRaw<{ prefixChunkCount: number }[]>`SELECT "prefixChunkCount" FROM "VideoAnalysisJob" WHERE id = ${jobId} FOR UPDATE`;
      if (!locked) return;
      await DocumentChunkRepo.spliceChunks(documentId, locked.prefixChunkCount, 0, rows, tx);
      await tx.videoAnalysisJob.update({ where: { id: jobId }, data: { prefixChunkCount: locked.prefixChunkCount + rows.length } });
    }, { timeout: 60_000 });
  }

  /** Puts the final analysis at the top of the document's text, with every timeline below it,
   * replacing whatever analysis chunks were there. */
  /** False when the transcript was being rewritten, so nothing was written: the job's next run
   * (extraction queues it again when the transcript is READY) writes it. */
  private static async writePrefix(job: VideoAnalysisJob, doc: VideoDocument, segments: VideoAnalysisSegment[]): Promise<boolean> {
    const rows = await embedPages(doc.id, prefixPages(job.analysisText, segments));
    return prisma.$transaction(async (tx) => {
      if (!(await VideoAnalysisSvc.transcriptReady(doc.id, tx))) return false;
      const [locked] = await tx.$queryRaw<{ prefixChunkCount: number }[]>`SELECT "prefixChunkCount" FROM "VideoAnalysisJob" WHERE id = ${job.id} FOR UPDATE`;
      if (!locked) return false;
      await DocumentChunkRepo.spliceChunks(doc.id, 0, locked.prefixChunkCount, rows, tx);
      await tx.videoAnalysisJob.update({ where: { id: job.id }, data: { prefixChunkCount: rows.length } });
      return true;
    }, { timeout: 120_000 });
  }

  /** Sets a job aside that can't run as things stand (no file, a KR video, a failed transcript), so
   * the stale sweep stops sending it again. A new message (extraction, a re-drive) runs it again. */
  private static async park(jobId: string, why: string): Promise<VideoRunOutcome> {
    await VideoAnalysisRepo.update(jobId, { status: VideoAnalysisStatus.PENDING, holdReason: VIDEO_HOLD_REASONS.notAnalyzable, lastError: why });
    return { kind: "gone" };
  }

  /** A failed attempt: wait VIDEO_RETRY_DELAYS_S (or longer, when chat-wonder asked), or after
   * VIDEO_MAX_ATTEMPTS go to the dead-letter queue. */
  private static async failAttempt(jobId: string, doc: VideoDocument | null, error: string, retryAfterS: number | null): Promise<VideoRunOutcome> {
    const current = await VideoAnalysisRepo.findById(jobId);
    if (!current) return { kind: "gone" };
    const attempts = current.attempts + 1;
    if (attempts >= VIDEO_MAX_ATTEMPTS) return VideoAnalysisSvc.deadLetter(jobId, doc, error, attempts);
    const delay = retryDelaySeconds(attempts, retryAfterS);
    const job = await VideoAnalysisRepo.update(jobId, {
      status: VideoAnalysisStatus.RETRY_WAIT, attempts, nextAttemptAt: new Date(Date.now() + delay * 1000), lastError: error.slice(0, 2000),
    });
    logger.warn("Video analysis: will retry", { documentId: current.documentId, attempts, delaySeconds: delay, error });
    if (doc) emitProgress(doc, job, { stage: "waiting" });
    return { kind: "retry", inSeconds: delay };
  }

  /** Stops retrying: a permanent failure (a corrupt file, a cut MediaConvert can't make, no access to
   * gpt-6.3-astra) or too many attempts. Nothing is lost: the job, its finished segments and the
   * message stay, and a re-drive resumes it. */
  private static async deadLetter(jobId: string, doc: VideoDocument | null, error: string, attempts?: number): Promise<VideoRunOutcome> {
    const job = await VideoAnalysisRepo.update(jobId, {
      status: VideoAnalysisStatus.DEAD_LETTER, nextAttemptAt: null, lastError: error.slice(0, 2000), ...(attempts !== undefined ? { attempts } : {}),
    });
    logger.error("Video analysis: dead-lettered", { documentId: job.documentId, attempts: job.attempts, error });
    if (doc) emitProgress(doc, job, { stage: "waiting" });
    return { kind: "dead_letter", reason: error };
  }
}
