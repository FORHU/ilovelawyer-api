import {
  TranscribeClient,
  StartTranscriptionJobCommand,
  GetTranscriptionJobCommand,
  DeleteTranscriptionJobCommand,
  ListTranscriptionJobsCommand,
} from "@aws-sdk/client-transcribe";
import axios from "axios";
import TranscriptionRepo from "../repositories/transcription.repository";
import TranscriptionExtractionSvc from "./transcription-extraction.service";
import HttpError from "../utils/http-error";
import CaseAccess from "../utils/case-access";
import ChatSvc from "./chat.service";
import logger from "../utils/logger";
import { AWS_S3_BUCKET } from "../config";
import { awsClientConfig } from "../lib/aws-client-config";
import SecurityAuditSvc from "./security-audit.service";
import type { WorkspaceScope } from "../utils/workspace";
import type { TenantCode } from "../types/tenant-code";
import { maskResidentNumbers } from "../utils/kr-resident-number";

const SUPPORTED_FORMATS = ["mp3", "wav", "flac", "ogg", "webm", "weba", "m4a", "mp4", "amr"];

function getMediaFormat(s3Key: string): string | undefined {
  const ext = s3Key.split(".").pop()?.toLowerCase();
  return SUPPORTED_FORMATS.includes(ext ?? "") ? ext : undefined;
}

function getTranscribeClient() {
  return new TranscribeClient({ ...awsClientConfig });
}

/** Starts an AWS Transcribe batch job for audio/video already sitting in S3. Shared by
 * TranscriptionSvc.startBatchJob (Transcription page) and the Case Document extraction pipeline
 * (mp3/mp4 evidence uploads), so both use identical language/diarization settings. */
export async function startTranscribeJob(
  s3Key: string,
  jobName: string,
  // Recordings of several people (the default) get speaker labels; a dictation is one voice.
  { languageOptions = ["en-US", "tl-PH", "ko-KR"], speakerLabels = true }: { languageOptions?: string[]; speakerLabels?: boolean } = {},
): Promise<void> {
  if (!AWS_S3_BUCKET) throw new HttpError("AWS_S3_BUCKET is not configured", 500);
  const mediaFormat = getMediaFormat(s3Key);
  const params: any = {
    TranscriptionJobName: jobName,
    // AWS identifies a language among two or more; a single one is simply stated.
    ...(languageOptions.length === 1 ? { LanguageCode: languageOptions[0] } : { IdentifyLanguage: true, LanguageOptions: languageOptions }),
    Media: { MediaFileUri: `s3://${AWS_S3_BUCKET}/${s3Key}` },
    ...(speakerLabels ? { Settings: { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 } } : {}),
  };
  if (mediaFormat) params.MediaFormat = mediaFormat;
  await getTranscribeClient().send(new StartTranscriptionJobCommand(params));
}

export interface TranscribeJobResult {
  status: string;
  transcript?: string;
  /** The same transcript with a time on every line (timedTranscriptFrom), on COMPLETED. */
  timedTranscript?: string;
  failureReason?: string;
  /** The S3 key of the media the job read, for a caller that cleans up after itself. */
  mediaKey?: string;
}

/** "s3://bucket/some/key.webm" -> "some/key.webm" */
function s3KeyOf(uri: string | undefined): string | undefined {
  const match = uri?.match(/^s3:\/\/[^/]+\/(.+)$/);
  return match?.[1];
}

/** AWS answers a job name it doesn't know with a BadRequestException, not a typed not-found. */
export function isTranscribeJobNotFound(err: unknown): boolean {
  return (err as { name?: string } | null)?.name === "BadRequestException" && /couldn't be found/i.test((err as Error).message);
}

/** One-shot status check of a started job; on COMPLETED also fetches/formats the transcript. */
export async function getTranscribeJobResult(jobName: string): Promise<TranscribeJobResult> {
  const data = await getTranscribeClient().send(new GetTranscriptionJobCommand({ TranscriptionJobName: jobName }));
  const job = data.TranscriptionJob;
  if (!job) throw new HttpError("Job not found in AWS Transcribe", 404);

  const status = job.TranscriptionJobStatus ?? "UNKNOWN";
  const mediaKey = s3KeyOf(job.Media?.MediaFileUri);
  if (status === "COMPLETED" && job.Transcript?.TranscriptFileUri) {
    const { text, timed } = await fetchTranscript(job.Transcript.TranscriptFileUri);
    return { status, mediaKey, transcript: text, timedTranscript: timed };
  }
  if (status === "FAILED") return { status, mediaKey, failureReason: job.FailureReason };
  return { status, mediaKey };
}

/** The jobs whose name starts with `prefix`, for cleanup sweeps. */
export async function listTranscribeJobs(prefix: string): Promise<{ name: string; status: string; createdAt: Date }[]> {
  const found: { name: string; status: string; createdAt: Date }[] = [];
  let token: string | undefined;
  do {
    const page = await getTranscribeClient().send(new ListTranscriptionJobsCommand({ JobNameContains: prefix, NextToken: token }));
    for (const job of page.TranscriptionJobSummaries ?? []) {
      // JobNameContains matches anywhere in the name; only the ones that start with it are ours.
      if (job.TranscriptionJobName?.startsWith(prefix) && job.CreationTime) {
        found.push({ name: job.TranscriptionJobName, status: job.TranscriptionJobStatus ?? "UNKNOWN", createdAt: job.CreationTime });
      }
    }
    token = page.NextToken;
  } while (token);
  return found;
}

/** Removes the job and, with it, the transcript AWS keeps for it. */
export async function deleteTranscribeJob(jobName: string): Promise<void> {
  await getTranscribeClient().send(new DeleteTranscriptionJobCommand({ TranscriptionJobName: jobName }));
}

const TRANSCRIBE_POLL_INTERVAL_MS = 5_000;
// Kept under DocumentExtractionQueue's 15-minute JOB_HARD_TIMEOUT_MS, same as its Textract poll.
const TRANSCRIBE_MAX_WAIT_MS = 12 * 60_000;

/** Starts the error transcribeS3Media throws when Transcribe itself rejected the media (#193). */
export const TRANSCRIBE_JOB_FAILED = "AWS Transcribe job failed";

/** Transcribes S3 media end-to-end (start job, poll to completion) and returns the formatted
 * transcript text. Throws if the job fails or times out. */
export async function transcribeS3Media(
  s3Key: string,
  jobLabel: string,
  options?: {
    languageOptions?: string[];
    speakerLabels?: boolean;
    /** Given the timed transcript too (timedTranscriptFrom), for a caller that keeps it: a video's
     * analysis sends each part its lines. */
    onTimed?: (timed: string) => void;
  },
): Promise<string> {
  const jobName = `${jobLabel}-${Date.now()}`;
  const { onTimed, ...startOptions } = options ?? {};
  await startTranscribeJob(s3Key, jobName, startOptions);

  const deadline = Date.now() + TRANSCRIBE_MAX_WAIT_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, TRANSCRIBE_POLL_INTERVAL_MS));
    const result = await getTranscribeJobResult(jobName);
    if (result.status === "COMPLETED") {
      if (onTimed && result.timedTranscript) onTimed(result.timedTranscript);
      return result.transcript ?? "";
    }
    if (result.status === "FAILED") throw new Error(`${TRANSCRIBE_JOB_FAILED}: ${result.failureReason ?? "unknown reason"}`);
  }
  throw new Error("Timed out waiting for AWS Transcribe job");
}

export default class TranscriptionSvc {
  static async list(scope: WorkspaceScope, userId: string) {
    return TranscriptionRepo.findAllByUser(scope, userId);
  }

  static async listByCase(scope: WorkspaceScope, caseId: string, userId: string) {
    await CaseAccess.loadAccessibleCase(caseId, userId);
    return TranscriptionRepo.findAllByCase(scope, caseId);
  }

  /** Every by-id operation goes through this: org-scoped, and a transcription on a case the user
   * can't open (a confidential one, #346) reads as not found. */
  private static async loadVisible(id: string, scope: WorkspaceScope, userId: string) {
    const item = await TranscriptionRepo.findById(id, scope);
    if (!item) throw new HttpError("Transcription not found", 404);
    if (item.caseId) {
      await CaseAccess.loadAccessibleCase(item.caseId, userId).catch(() => {
        throw new HttpError("Transcription not found", 404);
      });
    }
    return item;
  }

  static async getById(id: string, scope: WorkspaceScope, userId: string) {
    return TranscriptionSvc.loadVisible(id, scope, userId);
  }

  /** loadVisible for changing a transcription. One on a case is the case's, so it takes what any
   * change to the case's material does — read-only for a view-only person on a confidential case
   * (CaseAccess.assertCanContribute). */
  private static async loadForChange(id: string, scope: WorkspaceScope, userId: string) {
    const item = await TranscriptionSvc.loadVisible(id, scope, userId);
    if (item.caseId) await CaseAccess.assertCanContribute(item.caseId, userId);
    return item;
  }

  static async create(scope: WorkspaceScope & { tenantCode?: TenantCode }, userId: string, data: {
    title?: string;
    audioFileId?: string;
    transcript?: string;
    duration?: number;
    jobName?: string;
    status?: string;
    caseId?: string | null;
    consultationId?: string | null;
  }) {
    // Adding a transcription to a case adds to the case's material, like uploading a document.
    if (data.caseId) await CaseAccess.assertCanContribute(data.caseId, userId);
    // Same for filing it on a consultation, which reads it into that chat's answers.
    if (data.consultationId) await ChatSvc.assertConsultationWritable(scope, userId, data.consultationId);
    if (data.transcript) data.transcript = maskResidentNumbers(data.transcript, scope.tenantCode);
    return TranscriptionRepo.create(scope, userId, {
      title: data.title ?? "Untitled Transcription",
      ...data,
    });
  }

  static async startBatchJob(id: string, scope: WorkspaceScope, userId: string) {
    const item = await TranscriptionSvc.loadForChange(id, scope, userId);

    const s3Key = item.audioFile?.s3Key;
    if (!s3Key) throw new HttpError("No audio file or S3 key linked to this transcription", 400);
    if (!AWS_S3_BUCKET) throw new HttpError("AWS_S3_BUCKET is not configured", 500);

    const jobName = `transcription-${id}-${Date.now()}`;
    try {
      await startTranscribeJob(s3Key, jobName);
    } catch (err) {
      logger.error("Failed to start AWS Transcribe job", { err, transcriptionId: id, jobName, s3Key });
      throw new HttpError(
        `Failed to start transcription${err instanceof Error ? `: ${err.message}` : ""}`,
        502,
      );
    }

    await TranscriptionRepo.update(id, scope, { jobName, status: "IN_PROGRESS" });

    return { jobName, status: "IN_PROGRESS" };
  }

  static async pollJobStatus(id: string, scope: WorkspaceScope & { tenantCode?: TenantCode }, userId: string) {
    const item = await TranscriptionSvc.loadVisible(id, scope, userId);
    if (!item.jobName) throw new HttpError("No transcription job started for this record", 400);

    let result;
    try {
      result = await getTranscribeJobResult(item.jobName);
    } catch (err) {
      logger.error("Failed to poll AWS Transcribe job", { err, transcriptionId: id, jobName: item.jobName });
      if (err instanceof HttpError) throw err;
      throw new HttpError(
        `Failed to check transcription status${err instanceof Error ? `: ${err.message}` : ""}`,
        502,
      );
    }

    if (result.status === "COMPLETED" && result.transcript !== undefined) {
      result.transcript = maskResidentNumbers(result.transcript, scope.tenantCode);
      await TranscriptionRepo.update(id, scope, { status: result.status, transcript: result.transcript });
    } else if (result.status === "FAILED") {
      logger.error("AWS Transcribe job failed", { transcriptionId: id, jobName: item.jobName, failureReason: result.failureReason });
      await TranscriptionRepo.update(id, scope, { status: result.status });
    }
    return result;
  }

  static async update(id: string, scope: WorkspaceScope & { tenantCode?: TenantCode }, userId: string, data: {
    title?: string;
    transcript?: string;
    duration?: number;
    caseId?: string | null;
    consultationId?: string | null;
  }) {
    const item = await TranscriptionSvc.loadForChange(id, scope, userId);
    // Moving it onto a case adds to that case's material too.
    if (data.caseId && data.caseId !== item.caseId) await CaseAccess.assertCanContribute(data.caseId, userId);
    if (data.consultationId && data.consultationId !== item.consultationId) {
      await ChatSvc.assertConsultationWritable(scope, userId, data.consultationId);
    }
    if (data.transcript) data.transcript = maskResidentNumbers(data.transcript, scope.tenantCode);
    await TranscriptionRepo.update(id, scope, data);
    return TranscriptionRepo.findById(id, scope);
  }

  static async delete(id: string, scope: WorkspaceScope, userId: string) {
    const item = await TranscriptionSvc.loadForChange(id, scope, userId);
    await TranscriptionRepo.delete(id, scope);
    await SecurityAuditSvc.record({
      action: "transcription.deleted",
      organizationId: scope.organizationId,
      targetType: "transcription",
      targetId: id,
      targetName: item.title ?? null,
      caseId: item.caseId ?? null,
    });
  }

  /** Chunk → embed → store the transcript text (ADR 0013), same shared pipeline the Case
   * Document RAG pipeline uses. Idempotent: re-running deletes and re-inserts fresh chunks.
   * Ownership is checked here (org-scoped findById); the pipeline itself operates unscoped. */
  static async chunk(id: string, scope: WorkspaceScope, userId: string) {
    await TranscriptionSvc.loadForChange(id, scope, userId);
    return TranscriptionExtractionSvc.process(id);
  }
}

/** "[hh:mm:ss]" for a time in seconds. */
function clockOf(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}`;
}

/** A line of the timed transcript ends after this many words even mid-sentence. */
const TIMED_LINE_MAX_WORDS = 30;

/**
 * The transcript with a time on every line, from Transcribe's word times: one line per sentence,
 * and a new line at a change of speaker or a pause of over 1.5 seconds, each starting with when
 * it starts, "[00:03:56] Speaker 1: Stop the car." The speaker label is left off when Transcribe
 * found one speaker. For the video analysis backup (chat-wonder's Bedrock path, which can't hear
 * the video): each part is sent the lines in its time range. "" when the results have no word times.
 */
export function timedTranscriptFrom(results: any): string {
  const items: any[] = Array.isArray(results?.items) ? results.items : [];
  const segments: any[] = Array.isArray(results?.speaker_labels?.segments) ? results.speaker_labels.segments : [];
  const speakerAt = new Map<string, string>();
  for (const seg of segments) {
    for (const item of seg.items ?? []) if (item.start_time) speakerAt.set(String(parseFloat(item.start_time)), seg.speaker_label);
  }
  const speakerOf = (start: number): string | null => {
    const exact = speakerAt.get(String(start));
    if (exact) return exact;
    const seg = segments.find((sg) => start >= parseFloat(sg.start_time) && start <= parseFloat(sg.end_time));
    return seg?.speaker_label ?? null;
  };
  const speakerCount = new Set(segments.map((sg) => sg.speaker_label)).size;
  const lines: string[] = [];
  let words: string[] = [];
  let lineStart = 0;
  let lineSpeaker: string | null = null;
  let lastEnd = -1;
  let wordCount = 0;
  const flush = () => {
    if (!words.length) return;
    let text = words.join(" ").replace(/ ([,.!?;:])/g, "$1").trim();
    text = text.charAt(0).toUpperCase() + text.slice(1);
    const who = speakerCount > 1 && lineSpeaker ? `Speaker ${lineSpeaker.replace("spk_", "")}: ` : "";
    lines.push(`[${clockOf(lineStart)}] ${who}${text}`);
    words = [];
    wordCount = 0;
  };
  for (const item of items) {
    const content = item?.alternatives?.[0]?.content;
    if (typeof content !== "string") continue;
    if (item.type === "punctuation") {
      if (words.length) words.push(content);
      if (/[.!?]/.test(content)) flush();
      continue;
    }
    const start = parseFloat(item.start_time);
    const end = parseFloat(item.end_time);
    if (!Number.isFinite(start)) continue;
    const speaker = speakerOf(start);
    const pause = lastEnd >= 0 && start - lastEnd > 1.5;
    if (words.length && (speaker !== lineSpeaker || pause || wordCount >= TIMED_LINE_MAX_WORDS)) flush();
    if (!words.length) {
      lineStart = start;
      lineSpeaker = speaker;
    }
    words.push(content);
    wordCount += 1;
    lastEnd = Number.isFinite(end) ? end : start;
  }
  flush();
  return lines.join("\n");
}

/** A finished job's transcript, as the app shows it (fetchTranscriptText) and with a time on every line. */
export async function fetchTranscript(url: string): Promise<{ text: string; timed: string }> {
  try {
    const { data } = await axios.get(url);
    let timed = "";
    try {
      timed = timedTranscriptFrom(data?.results);
    } catch {
      timed = "";
    }
    return { text: formatTranscript(data), timed };
  } catch {
    return { text: "", timed: "" };
  }
}

export async function fetchTranscriptText(url: string): Promise<string> {
  return (await fetchTranscript(url)).text;
}

function formatTranscript(data: any): string {
  try {
    if (!data?.results) return "";

    if (!data.results.speaker_labels?.segments) {
      return data.results.transcripts?.[0]?.transcript ?? "";
    }

    const wordSpeakerMap = new Map<number, string>();
    data.results.speaker_labels.segments.forEach((seg: any) => {
      seg.items?.forEach((item: any) => {
        if (item.start_time) {
          const t = parseFloat(item.start_time);
          if (!isNaN(t)) wordSpeakerMap.set(t, seg.speaker_label);
        }
      });
    });

    const getSpeaker = (startTime: number): string => {
      for (const [t, spk] of wordSpeakerMap.entries()) {
        if (Math.abs(t - startTime) < 0.005) return spk;
      }
      for (const seg of data.results.speaker_labels.segments) {
        if (startTime >= parseFloat(seg.start_time) && startTime <= parseFloat(seg.end_time)) {
          return seg.speaker_label;
        }
      }
      return "spk_0";
    };

    // AWS Transcribe's diarization always returns a speaker_labels.segments array once
    // ShowSpeakerLabels is on — even a solo recording gets every segment tagged "spk_0". Without
    // this check, a single-speaker transcript still got a "[Speaker 0]:" turn label on every
    // pause/paragraph split below, reading as a multi-person conversation transcript for a
    // recording that was never a dialogue. Only genuinely multi-speaker audio gets the tagged
    // conversational format; one detected speaker gets plain paragraph text instead.
    const speakerCount = new Set(
      data.results.speaker_labels.segments.map((seg: any) => seg.speaker_label),
    ).size;

    const items = data.results.items;
    let fullTranscript = "";
    let currentSpeaker = "";
    let currentStartTime = 0;
    let currentBuffer: string[] = [];
    let lastWordEndTime = 0;

    items.forEach((item: any) => {
      const content = item.alternatives[0].content;
      if (item.type === "punctuation") {
        currentBuffer.push(content);
        return;
      }

      const itemStart = parseFloat(item.start_time);
      const itemEnd = parseFloat(item.end_time);
      const speakerLabel = getSpeaker(itemStart);
      const speaker = `Speaker ${speakerLabel.replace("spk_", "")}`;

      const isPause = lastWordEndTime > 0 && itemStart - lastWordEndTime > 2.0;
      const lastChar = currentBuffer[currentBuffer.length - 1] ?? "";
      const isParagraphSplit = [".", "?", "!"].includes(lastChar) && currentBuffer.length >= 45;
      const shouldSplit = speaker !== currentSpeaker || isPause || isParagraphSplit;

      if (currentSpeaker === "") {
        currentSpeaker = speaker;
        currentStartTime = itemStart;
        currentBuffer.push(content);
      } else if (shouldSplit) {
        let text = currentBuffer.join(" ").replace(/ ([,.!?;:])/g, "$1");
        text = text.charAt(0).toUpperCase() + text.slice(1);
        if (!/[.!?]$/.test(text)) text += ".";
        fullTranscript +=
          speakerCount > 1 ? `[TS:${currentStartTime.toFixed(2)}] [${currentSpeaker}]: ${text}\n\n` : `${text}\n\n`;
        currentSpeaker = speaker;
        currentStartTime = itemStart;
        currentBuffer = [content];
      } else {
        currentBuffer.push(content);
      }

      lastWordEndTime = itemEnd;
    });

    if (currentBuffer.length > 0) {
      let text = currentBuffer.join(" ").replace(/ ([,.!?;:])/g, "$1");
      text = text.charAt(0).toUpperCase() + text.slice(1);
      if (!/[.!?]$/.test(text)) text += ".";
      fullTranscript +=
        speakerCount > 1 ? `[TS:${currentStartTime.toFixed(2)}] [${currentSpeaker}]: ${text}\n\n` : `${text}\n\n`;
    }

    return fullTranscript.trim() || (data.results.transcripts?.[0]?.transcript ?? "");
  } catch {
    return "";
  }
}
