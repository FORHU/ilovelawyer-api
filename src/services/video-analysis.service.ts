import { randomUUID } from "crypto";
import { mkdtemp, rm, statfs } from "fs/promises";
import { hostname, tmpdir } from "os";
import { join } from "path";
import { VideoAnalysisJob, VideoAnalysisSegment, VideoAnalysisStatus } from "@prisma/client";
import prisma from "../lib/prisma";
import { sendMessage } from "../lib/sqs";
import { emitToUser, type VideoProgressPayload } from "../lib/socket";
import { VIDEO_ANALYSIS_QUEUE_URL, VIDEO_ORG_MONTHLY_CAP_ENABLED, VIDEO_TENANT_MONTHLY_LIMIT_USD, VIDEO_USER_MONTHLY_LIMIT_USD } from "../config";
import {
  VIDEO_BIG_COST_USD,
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
  VIDEO_SEGMENT_URL_TTL_S,
} from "../constants";
import VideoAnalysisRepo, { type VideoDocument } from "../repositories/video-analysis.repository";
import DocumentChunkRepo, { type NewChunk } from "../repositories/document-chunk.repository";
import { downloadObjectToTempFile, getPresignedGetUrl, uploadFileToS3 } from "../utils/s3";
import {
  UnreadableVideoError,
  cutSegment,
  formatClock,
  keyframeTimes,
  planSegments,
  probeVideo,
  reencodeVideo,
  sha256File,
} from "../utils/video-split";
import { analyzeVideoSegment, finalVideoAnalysis, type VideoCallResult, type VideoUsageOwner } from "../utils/chat-wonder-video";
import { chunkPages } from "../utils/chunking";
import { embedTexts } from "../utils/embedding";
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
/** Temp disk a video needs, as a multiple of its size: the original, its segments one at a time,
 * and a re-encoded copy when stream copy fails. */
export const VIDEO_TEMP_DISK_FACTOR = 3;

/** Free bytes on the temp disk. Null when the platform can't say. */
export async function freeTempBytes(dir = tmpdir()): Promise<number | null> {
  try {
    const s = await statfs(dir);
    return s.bavail * s.bsize;
  } catch {
    return null;
  }
}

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

/** Text a finished segment is indexed as, until the final analysis replaces it at the top. */
export function segmentPageText(seg: Pick<VideoAnalysisSegment, "segmentIndex" | "startSec" | "endSec">, segmentCount: number, timeline: string): string {
  return `[Video segment ${seg.segmentIndex + 1} of ${segmentCount}, ${formatClock(seg.startSec)} to ${formatClock(seg.endSec)}: an AI-generated timeline of what is seen and heard (gpt-6.3-astra); it may be imperfect]\n\n${timeline}`;
}

/** The analysis and timelines that go in front of the transcript, in reading order. */
export function prefixPages(analysisText: string | null, segments: Pick<VideoAnalysisSegment, "segmentIndex" | "startSec" | "endSec" | "timeline">[]) {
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
  for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
    const batch = chunks.slice(i, i + EMBED_BATCH);
    const embeddings = await embedTexts(batch.map((c) => c.text));
    batch.forEach((c, j) =>
      rows.push({ caseDocumentId: documentId, chunkIndex: 0, chunkText: c.text, charCount: c.text.length, embedding: embeddings[j], pageNumber: c.pageNumber }),
    );
  }
  return rows;
}

function tenantOf(doc: VideoDocument): string | null {
  return doc.organization?.tenantId ?? doc.user?.tenantId ?? null;
}

function ownerOf(doc: VideoDocument): VideoUsageOwner {
  return { userId: doc.userId, organizationId: doc.organizationId, caseId: doc.caseId, consultationId: doc.consultationId, tenantId: tenantOf(doc) };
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
  /** Seam for the spec. */
  static freeTempBytes = freeTempBytes;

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

  /** Called once a document's transcript is indexed (DocumentExtractionSvc): queues the video's
   * analysis. Never throws. KR videos are transcribed only, never analyzed, the same as photos. */
  static async enqueueForDocument(
    doc: { id: string; mimeType?: string | null; name: string },
    tenantCode: string | null | undefined,
    queueUrl = VIDEO_ANALYSIS_QUEUE_URL,
  ): Promise<void> {
    try {
      if (!queueUrl || tenantCode === "KR" || !isVideoDocument(doc.mimeType, doc.name)) return;
      await VideoAnalysisRepo.upsertForDocument(doc.id);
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
   * range and timeline, and a short-lived URL for the segment file. */
  static async segmentsForChat(documentId: string) {
    const job = await VideoAnalysisRepo.findByDocument(documentId);
    if (!job) return { status: null, analysisReady: false, segments: [] };
    const segments = await VideoAnalysisRepo.listSegments(job.id);
    return {
      status: job.status,
      analysisReady: job.status === VideoAnalysisStatus.DONE,
      model: VIDEO_MODEL,
      segments: await Promise.all(
        segments.map(async (s) => ({
          index: s.segmentIndex,
          startSec: s.startSec,
          endSec: s.endSec,
          timeline: s.timeline,
          url: await getPresignedGetUrl(s.s3Key, VIDEO_SEGMENT_URL_TTL_S),
        })),
      ),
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
    if (!(await VideoAnalysisRepo.acquireLease(job.id, WORKER_ID, new Date(now.getTime() + VIDEO_JOB_LEASE_MS), now))) return { kind: "busy" };

    const heartbeat = setInterval(() => {
      VideoAnalysisRepo.renewLease(job.id, WORKER_ID, new Date(Date.now() + VIDEO_JOB_LEASE_MS)).catch(() => {});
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
      await VideoAnalysisRepo.releaseLease(job.id, WORKER_ID).catch(() => {});
    }
  }

  private static async runLeased(startJob: VideoAnalysisJob, ctx: VideoRunContext): Promise<VideoRunOutcome> {
    let job = startJob;
    const doc = await VideoAnalysisRepo.findDocument(job.documentId);
    if (!doc?.file?.s3Key) return { kind: "gone" };
    const tenantCode = doc.organization?.tenant?.code ?? doc.user?.tenant?.code;
    if (tenantCode === "KR") return { kind: "gone" };
    // The analysis goes on top of the transcript: wait for it. A failed transcript is queued
    // again when the document is (extraction calls enqueueForDocument once it is READY).
    if (doc.ragStatus === "PENDING") return { kind: "retry", inSeconds: TRANSCRIPT_WAIT_S };
    if (doc.ragStatus !== "READY") return { kind: "gone" };

    if (job.status === VideoAnalysisStatus.DONE) {
      // The transcript was indexed again, which cleared the analysis chunks: put them back.
      if (job.analysisText && job.prefixChunkCount === 0) {
        await VideoAnalysisSvc.writePrefix(job, doc, await VideoAnalysisRepo.listSegments(job.id));
      }
      return { kind: "done" };
    }
    // A message for a dead-lettered job is a re-drive: count attempts from zero again.
    if (job.status === VideoAnalysisStatus.DEAD_LETTER) job = await VideoAnalysisRepo.update(job.id, { attempts: 0, nextAttemptAt: null });

    if (doc.userId && !(await ConsentSvc.mayRunAi(doc.userId))) {
      job = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.PENDING, holdReason: VIDEO_HOLD_REASONS.consent });
      emitProgress(doc, job, { stage: "held" });
      return { kind: "held", reason: VIDEO_HOLD_REASONS.consent };
    }

    // Known length: check the holds before downloading anything, so a held video isn't fetched again.
    if (job.durationSec != null) {
      const early = await VideoAnalysisSvc.holdJob(job, doc);
      if (early) return early;
    }
    const needsDownload = job.durationSec == null || job.segmentCount === 0;
    if (needsDownload && doc.fileSize) {
      // Checked before the download: a video too big for this worker's temp disk can't fit on a
      // retry either, so it stops here with its reason instead of filling the disk.
      const free = await VideoAnalysisSvc.freeTempBytes();
      const needed = doc.fileSize * VIDEO_TEMP_DISK_FACTOR;
      if (free !== null && free < needed) {
        return VideoAnalysisSvc.deadLetter(job.id, doc, `Not enough temp disk for this video: needs about ${Math.ceil(needed / 1e9)} GB, ${Math.floor(free / 1e9)} GB free`);
      }
    }
    const download = needsDownload ? await downloadObjectToTempFile(doc.file.s3Key) : null;
    try {
      if (download && job.durationSec == null) {
        const probe = await probeVideo(download.path);
        if (!probe.hasVideo) {
          job = await VideoAnalysisRepo.update(job.id, {
            status: VideoAnalysisStatus.DONE, durationSec: probe.durationSec, lastError: "The file has no picture to analyze; it is indexed from its audio transcript.", finishedAt: new Date(),
          });
          emitProgress(doc, job, { stage: "done" });
          return { kind: "done" };
        }
        job = await VideoAnalysisRepo.update(job.id, {
          durationSec: probe.durationSec,
          videoSha256: await sha256File(download.path),
          estimatedCostUsd: estimateVideoCostUsd(probe.durationSec),
        });
      }

      const held = await VideoAnalysisSvc.holdJob(job, doc);
      if (held) return held;

      if (download && job.segmentCount === 0) {
        await VideoAnalysisSvc.split(job, doc, download.path);
      }
    } finally {
      await download?.cleanup();
    }

    job = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.RUNNING, holdReason: null, nextAttemptAt: null });
    emitProgress(doc, job, { stage: "segments" });

    const segmentsOutcome = await VideoAnalysisSvc.runSegments(job, doc, ctx);
    if (segmentsOutcome) return segmentsOutcome;
    return VideoAnalysisSvc.runFinal(job.id, doc);
  }

  /** Holds the job if a hold applies (holdReasonFor), else null. */
  private static async holdJob(job: VideoAnalysisJob, doc: VideoDocument): Promise<VideoRunOutcome | null> {
    const hold = await VideoAnalysisSvc.holdReasonFor(job, doc);
    if (!hold) return null;
    const held = await VideoAnalysisRepo.update(job.id, { status: VideoAnalysisStatus.PENDING, holdReason: hold });
    logger.info("Video analysis: held", { documentId: doc.id, holdReason: hold, estimatedCostUsd: held.estimatedCostUsd });
    emitProgress(doc, held, { stage: "held" });
    return { kind: "held", reason: hold };
  }

  /** Big video in a tenant that doesn't allow them; past the user's or the tenant's monthly limit
   * (in a tenant that doesn't allow big videos); or (once enabled) past the organization's monthly cap. Null when the job may run. A monthly
   * hold ends with the month (releaseMonthlyHolds). */
  static async holdReasonFor(job: VideoAnalysisJob, doc: VideoDocument): Promise<string | null> {
    const estimate = job.estimatedCostUsd ?? 0;
    const tenantId = tenantOf(doc);
    // A tenant that allows big videos (the admin's testing switch) is also past the user and
    // tenant monthly limits; the organization cap, once enabled, still applies.
    const allowsBig = await TenantSettingSvc.isBigVideosAllowed(tenantId);
    if (isBigVideo(estimate) && !allowsBig) return VIDEO_HOLD_REASONS.bigVideo;

    // What's left of this video: a resumed job has already been charged for its finished parts.
    const remaining = job.segmentCount ? estimate * (1 - job.segmentsDone / job.segmentCount) : estimate;
    const since = monthStartUtc();
    if (!allowsBig && VIDEO_USER_MONTHLY_LIMIT_USD > 0 && doc.userId) {
      const spent = await VideoAnalysisRepo.userVideoSpendSince(doc.userId, since);
      if (overMonthlyLimit(spent, remaining, VIDEO_USER_MONTHLY_LIMIT_USD)) return VIDEO_HOLD_REASONS.userMonthlyLimit;
    }
    if (!allowsBig && VIDEO_TENANT_MONTHLY_LIMIT_USD > 0 && tenantId) {
      const spent = await VideoAnalysisRepo.tenantVideoSpendSince(tenantId, since);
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
      finishedAt: job.finishedAt ? job.finishedAt.toISOString() : null,
      failed: job.status === VideoAnalysisStatus.DEAD_LETTER,
    };
  }

  /** Splits the original into overlapping Matroska segments on its keyframes, uploads them to S3
   * (video-segments/<documentId>/<index>.mkv) one at a time, and writes a row per segment with its
   * real start and end. A video that can't be stream-copied is re-encoded to H.264/AAC first. */
  private static async split(job: VideoAnalysisJob, doc: VideoDocument, originalPath: string) {
    const dir = await mkdtemp(join(tmpdir(), "video-split-"));
    const duration = job.durationSec ?? (await probeVideo(originalPath)).durationSec;
    const cutAll = async (source: string) => {
      const planned = planSegments(duration, await keyframeTimes(source), VIDEO_SEGMENT_SECONDS, VIDEO_SEGMENT_OVERLAP_SECONDS);
      const rows: { segmentIndex: number; startSec: number; endSec: number; s3Key: string }[] = [];
      for (const p of planned) {
        const file = join(dir, `${p.index}.mkv`);
        const realDuration = await cutSegment(source, p, file);
        const s3Key = `video-segments/${doc.id}/${p.index}.mkv`;
        await uploadFileToS3(s3Key, file, "video/x-matroska");
        await rm(file, { force: true });
        rows.push({ segmentIndex: p.index, startSec: p.startSec, endSec: p.startSec + realDuration, s3Key });
      }
      return rows;
    };
    try {
      let rows;
      try {
        rows = await cutAll(originalPath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT" || (err as { $metadata?: unknown }).$metadata) throw err;
        logger.warn("Video analysis: stream copy failed, re-encoding to H.264/AAC", { documentId: doc.id, err: (err as Error).message });
        const reencoded = join(dir, "reencoded.mkv");
        await reencodeVideo(originalPath, reencoded, duration);
        rows = await cutAll(reencoded);
      }
      await VideoAnalysisRepo.createSegments(job.id, rows);
      logger.info("Video analysis: split", { documentId: doc.id, segments: rows.length, durationSec: duration });
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** Analyzes every unfinished segment, VIDEO_SEGMENT_CONCURRENCY at a time, saving and indexing
   * each as it finishes. Null when all are done; otherwise what the queue should do. */
  private static async runSegments(job: VideoAnalysisJob, doc: VideoDocument, ctx: VideoRunContext): Promise<VideoRunOutcome | null> {
    const segments = await VideoAnalysisRepo.listSegments(job.id);
    const pending = segments.filter((s) => !s.timeline);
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
        // Consent can be withdrawn mid-run: no further part of the video goes to the model then.
        if (doc.userId && !(await ConsentSvc.mayRunAi(doc.userId))) {
          consentWithdrawn = true;
          return;
        }
        const result = await analyzeVideoSegment(
          {
            segmentUrl: await getPresignedGetUrl(seg.s3Key, VIDEO_SEGMENT_URL_TTL_S),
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
          const updated = await VideoAnalysisRepo.finishSegment(job.id, seg.id, result.value);
          await VideoAnalysisSvc.appendSegmentChunks(job.id, doc.id, segmentPageText(seg, segments.length, result.value));
          emitProgress(doc, updated, {
            stage: "segments",
            segment: { index: seg.segmentIndex, startSec: seg.startSec, endSec: seg.endSec, timeline: result.value },
          });
        } else {
          failure ??= { permanent: result.status === "permanent_failure", retryAfterS: result.retryAfterS, error: result.error ?? "segment failed" };
        }
      }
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
    const transcript = await DocumentChunkRepo.findTextFrom(doc.id, job.prefixChunkCount, FINAL_TRANSCRIPT_MAX_CHARS);
    const result: VideoCallResult<string> = await finalVideoAnalysis(
      {
        timelines: segments.map((s) => ({ index: s.segmentIndex, startSec: s.startSec, endSec: s.endSec, timeline: s.timeline ?? "" })),
        transcript,
        caseContext: await VideoAnalysisSvc.caseContext(doc.caseId),
        segmentUrls: await Promise.all(segments.map((s) => getPresignedGetUrl(s.s3Key, VIDEO_SEGMENT_URL_TTL_S))),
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
    await VideoAnalysisSvc.writePrefix(job, doc, segments);
    job = await VideoAnalysisRepo.update(jobId, { status: VideoAnalysisStatus.DONE, finishedAt: new Date(), lastError: null, nextAttemptAt: null });
    logger.info("Video analysis: done", { documentId: doc.id, segments: segments.length, costUsd: job.costUsd, estimatedCostUsd: job.estimatedCostUsd });
    emitProgress(doc, job, { stage: "done" });
    return { kind: "done" };
  }

  private static async caseContext(caseId: string | null): Promise<string> {
    if (!caseId) return "";
    try {
      const record = await VideoAnalysisRepo.findCaseForContext(caseId);
      if (!record) return "";
      const areaNames = record.caseAreas.length ? (await CaseAreaSvc.refsOf(record.caseAreas)).map((a) => a.name) : [];
      return CaseSvc.formatForAiContext(record, areaNames);
    } catch (err) {
      logger.warn("Video analysis: could not build the case context", { err, caseId });
      return "";
    }
  }

  /** Indexes one finished segment's timeline at the end of the analysis chunks, ahead of the
   * transcript, so the chat can answer about it while the rest is running. */
  private static async appendSegmentChunks(jobId: string, documentId: string, text: string) {
    const rows = await embedPages(documentId, [{ pageNumber: 1, text }]);
    await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ prefixChunkCount: number }[]>`SELECT "prefixChunkCount" FROM "VideoAnalysisJob" WHERE id = ${jobId} FOR UPDATE`;
      if (!locked) return;
      await DocumentChunkRepo.spliceChunks(documentId, locked.prefixChunkCount, 0, rows, tx);
      await tx.videoAnalysisJob.update({ where: { id: jobId }, data: { prefixChunkCount: locked.prefixChunkCount + rows.length } });
    }, { timeout: 60_000 });
  }

  /** Puts the final analysis at the top of the document's text, with every timeline below it,
   * replacing whatever analysis chunks were there. */
  private static async writePrefix(job: VideoAnalysisJob, doc: VideoDocument, segments: VideoAnalysisSegment[]) {
    const rows = await embedPages(doc.id, prefixPages(job.analysisText, segments));
    await prisma.$transaction(async (tx) => {
      const [locked] = await tx.$queryRaw<{ prefixChunkCount: number }[]>`SELECT "prefixChunkCount" FROM "VideoAnalysisJob" WHERE id = ${job.id} FOR UPDATE`;
      if (!locked) return;
      await DocumentChunkRepo.spliceChunks(doc.id, 0, locked.prefixChunkCount, rows, tx);
      await tx.videoAnalysisJob.update({ where: { id: job.id }, data: { prefixChunkCount: rows.length } });
    }, { timeout: 120_000 });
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

  /** Stops retrying: a permanent failure (corrupt file, a codec ffmpeg can't decode, no access to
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
