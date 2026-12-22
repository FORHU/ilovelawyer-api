import { spawn } from "child_process";
import { createHash } from "crypto";
import { createReadStream } from "fs";
import { FFMPEG_PATH } from "../config";

/** ffprobe ships next to ffmpeg; override when it isn't on PATH. */
const FFPROBE_PATH = process.env.FFPROBE_PATH || "ffprobe";

/** A video ffmpeg can't read at all (corrupt, or a codec it can't decode). Permanent: retrying the
 * same file can't help, so the job goes straight to the dead-letter queue (video analysis plan). */
export class UnreadableVideoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableVideoError";
  }
}

/** ffmpeg or ffprobe ran past its time limit and was killed. Not permanent: the attempt fails and
 * the job is retried, so a stalled read can't hold a worker's lease forever. */
export class VideoToolTimeoutError extends Error {
  constructor(binary: string, timeoutMs: number) {
    super(`${binary} took longer than ${Math.round(timeoutMs / 1000)} s and was stopped`);
    this.name = "VideoToolTimeoutError";
  }
}

/** Time limits for one ffmpeg/ffprobe run. A re-encode or an audio pull scales with the video's length. */
export const PROBE_TIMEOUT_MS = 2 * 60_000;
export const KEYFRAMES_TIMEOUT_MS = 15 * 60_000;
export const CUT_TIMEOUT_MS = 10 * 60_000;
export const reencodeTimeoutMs = (durationSec: number) => Math.max(30 * 60_000, durationSec * 2 * 1000);
export const audioExtractTimeoutMs = (durationSec: number) => Math.max(10 * 60_000, durationSec * 1000);

interface RunResult {
  stdout: string;
  stderr: string;
}

/** Runs a binary, collecting its output. Rejects with the exit code and the end of stderr, or with
 * VideoToolTimeoutError after `timeoutMs`, when the process is killed. */
export function runProcess(binary: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const proc = spawn(binary, args);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);
    const out: Buffer[] = [];
    let stderr = "";
    proc.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    proc.stderr.on("data", (chunk: Buffer) => {
      // Only the end matters for an error message; keep memory flat on a chatty run.
      stderr = (stderr + chunk.toString()).slice(-8000);
    });
    proc.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on("close", (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(new VideoToolTimeoutError(binary, timeoutMs));
      const stdout = Buffer.concat(out).toString();
      if (code === 0) resolve({ stdout, stderr });
      else reject(Object.assign(new Error(`${binary} exited with code ${code}: ${stderr.slice(-2000)}`), { exitCode: code }));
    });
  });
}

export interface VideoProbe {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
}

/** Duration and streams of a local file. Throws UnreadableVideoError when ffprobe can't read it. */
export async function probeVideo(path: string): Promise<VideoProbe> {
  let stdout: string;
  try {
    ({ stdout } = await runProcess(FFPROBE_PATH, [
      "-v", "error", "-show_entries", "format=duration:stream=codec_type,codec_name", "-of", "json", path,
    ], PROBE_TIMEOUT_MS));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || err instanceof VideoToolTimeoutError) throw err;
    throw new UnreadableVideoError(`ffprobe could not read the video: ${(err as Error).message}`);
  }
  const parsed = JSON.parse(stdout || "{}") as { format?: { duration?: string }; streams?: { codec_type?: string; codec_name?: string }[] };
  const streams = parsed.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video");
  const durationSec = Number(parsed.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) throw new UnreadableVideoError("The video has no readable duration");
  return {
    durationSec,
    hasVideo: !!video,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    videoCodec: video?.codec_name ?? null,
  };
}

/** Keyframe times (seconds) of the first video stream, from packet flags: no decoding, so it is
 * fast even for hours of footage. Stream copy can only cut at these. */
export async function keyframeTimes(path: string): Promise<number[]> {
  const { stdout } = await runProcess(FFPROBE_PATH, [
    "-v", "error", "-select_streams", "v:0", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0", path,
  ], KEYFRAMES_TIMEOUT_MS);
  const times: number[] = [];
  for (const line of stdout.split("\n")) {
    const [time, flags] = line.split(",");
    if (flags?.includes("K")) {
      const t = Number(time);
      if (Number.isFinite(t)) times.push(t);
    }
  }
  return times.sort((a, b) => a - b);
}

export interface PlannedSegment {
  index: number;
  /** A keyframe: where stream copy really starts. */
  startSec: number;
  /** How much to copy from startSec. Overlaps the next segment's start by `overlapSec`. */
  durationSec: number;
}

/**
 * Plans segments of about `segmentSec` on the video's keyframes. Each segment starts on a
 * keyframe (so its real start is known without re-reading it) and runs `overlapSec` past the next
 * segment's start, so an event at a boundary is seen whole in at least one segment. Where keyframes
 * are further apart than a segment (some CCTV), a segment simply runs to the next keyframe.
 */
export function planSegments(durationSec: number, keyframes: number[], segmentSec: number, overlapSec: number): PlannedSegment[] {
  const step = Math.max(1, segmentSec - overlapSec);
  const kfs = keyframes.filter((t) => t >= 0 && t < durationSec);
  if (kfs.length === 0 || kfs[0] > 0.5) kfs.unshift(0);

  const starts: number[] = [kfs[0]];
  for (;;) {
    const start = starts[starts.length - 1];
    if (start + segmentSec >= durationSec) break;
    const target = start + step;
    // The latest keyframe at or before the target that moves forward; else the first one after.
    let next: number | undefined;
    for (const k of kfs) {
      if (k <= start) continue;
      if (k <= target) next = k;
      else {
        next ??= k;
        break;
      }
    }
    if (next === undefined || next >= durationSec) break;
    starts.push(next);
  }

  return starts.map((startSec, index) => {
    const nextStart = starts[index + 1];
    const end = nextStart === undefined ? durationSec : Math.min(durationSec, nextStart + overlapSec);
    return { index, startSec, durationSec: Math.max(0.1, end - startSec) };
  });
}

/** Copies one planned segment out of `input` into a Matroska file (holds any codec). Returns its
 * real duration, read back with ffprobe. */
export async function cutSegment(input: string, segment: PlannedSegment, outPath: string): Promise<number> {
  await runProcess(FFMPEG_PATH, [
    "-v", "error", "-y",
    "-ss", segment.startSec.toFixed(3), "-i", input,
    "-t", segment.durationSec.toFixed(3),
    "-map", "0:v:0?", "-map", "0:a:0?",
    "-c", "copy", "-avoid_negative_ts", "make_zero",
    outPath,
  ], CUT_TIMEOUT_MS);
  const { durationSec } = await probeVideo(outPath);
  return durationSec;
}

/** Re-encodes a video ffmpeg can't stream-copy into H.264/AAC, so it can be split. Throws
 * UnreadableVideoError when ffmpeg can't decode it either. */
export async function reencodeVideo(input: string, outPath: string, durationSec: number): Promise<void> {
  try {
    await runProcess(FFMPEG_PATH, [
      "-v", "error", "-y", "-i", input,
      "-map", "0:v:0?", "-map", "0:a:0?",
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-c:a", "aac",
      outPath,
    ], reencodeTimeoutMs(durationSec));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT" || err instanceof VideoToolTimeoutError) throw err;
    throw new UnreadableVideoError(`ffmpeg could not decode the video: ${(err as Error).message}`);
  }
}

/** Pulls the audio track out of a video into M4A, for AWS Transcribe (which doesn't take mov, avi
 * or mkv). Returns false when the file has no audio track. */
export async function extractAudioToM4a(input: string, outPath: string): Promise<boolean> {
  const probe = await probeVideo(input);
  if (!probe.hasAudio) return false;
  await runProcess(FFMPEG_PATH, ["-v", "error", "-y", "-i", input, "-vn", "-map", "0:a:0", "-c:a", "aac", "-b:a", "128k", outPath], audioExtractTimeoutMs(probe.durationSec));
  return true;
}

/** SHA-256 of a local file, hex, streamed. */
export function sha256File(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

/** "hh:mm:ss" for a time in seconds. */
export function formatClock(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const hh = String(Math.floor(s / 3600)).padStart(2, "0");
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}
