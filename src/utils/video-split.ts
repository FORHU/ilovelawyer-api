import mediaInfoFactory from "mediainfo.js";
import { headObjectInfo, readObjectRange } from "./s3";

/** A video that can't be read at all (corrupt, or not a video). Permanent: retrying the same file
 * can't help, so the job goes straight to the dead-letter queue (video analysis plan). */
export class UnreadableVideoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnreadableVideoError";
  }
}

export interface VideoProbe {
  durationSec: number;
  hasVideo: boolean;
  hasAudio: boolean;
  /** Picture height in pixels, when the header says. */
  videoHeight: number | null;
  /** S3's size and ETag of the object that was read. */
  sizeBytes: number;
  etag: string | null;
}

/** Most a probe may read of one file. MediaInfo reads the header and a few samples: a two-minute
 * 60 MB test file took about 10 MB. Past this it stops, so a strange file can't pull a whole
 * multi-gigabyte video through memory. */
export const PROBE_MAX_READ_BYTES = 128 * 1024 * 1024;

type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

interface MediaInfoTrack {
  "@type"?: string;
  Duration?: number | string;
  Height?: number | string;
}

/** Reads a video's length and tracks from its header with MediaInfo (mediainfo.js, WebAssembly),
 * through `read`: only the bytes it asks for are fetched, held in memory, never written to disk. */
export async function probeWithReader(sizeBytes: number, read: ReadRange, etag: string | null = null): Promise<VideoProbe> {
  const mediainfo = await mediaInfoFactory({ format: "object" });
  let readBytes = 0;
  try {
    const result = await mediainfo.analyzeData(sizeBytes, async (chunkSize: number, offset: number) => {
      const length = Math.max(0, Math.min(chunkSize, sizeBytes - offset));
      readBytes += length;
      if (readBytes > PROBE_MAX_READ_BYTES) throw new UnreadableVideoError("The video's header could not be read without reading most of the file");
      return read(offset, length);
    });
    const tracks = ((result as { media?: { track?: MediaInfoTrack[] } }).media?.track ?? []) as MediaInfoTrack[];
    const general = tracks.find((t) => t["@type"] === "General");
    const video = tracks.find((t) => t["@type"] === "Video");
    const durations = [general, video].map((t) => Number(t?.Duration)).filter((d) => Number.isFinite(d) && d > 0);
    if (!general || durations.length === 0) throw new UnreadableVideoError("The video has no readable length");
    const height = Number(video?.Height);
    return {
      durationSec: Math.max(...durations),
      hasVideo: !!video,
      hasAudio: tracks.some((t) => t["@type"] === "Audio"),
      videoHeight: Number.isFinite(height) && height > 0 ? height : null,
      sizeBytes,
      etag,
    };
  } catch (err) {
    if (err instanceof UnreadableVideoError) throw err;
    // A failed S3 read is ours, not the file's: let it count as a failed attempt.
    if ((err as { $metadata?: unknown }).$metadata) throw err;
    throw new UnreadableVideoError(`The video could not be read: ${(err as Error).message ?? String(err)}`);
  } finally {
    mediainfo.close();
  }
}

/** Probes a video in S3 by ranged reads (video analysis; mov/avi/mkv audio for transcription). */
export async function probeS3Video(s3Key: string): Promise<VideoProbe> {
  const { size, etag } = await headObjectInfo(s3Key);
  if (!size) throw new UnreadableVideoError("The video file is empty");
  return probeWithReader(size, (offset, length) => readObjectRange(s3Key, offset, length), etag);
}

export interface PlannedSegment {
  index: number;
  /** Whole seconds: the ffmpeg function cuts exactly here. */
  startSec: number;
  /** Where it ends in the full video: `overlapSec` past the next segment's start, or the end. */
  endSec: number;
  /** True for the last segment, cut to the end of the video. */
  last: boolean;
}

/**
 * Plans segments of `segmentSec`, each starting `segmentSec - overlapSec` after the last, so an
 * event at a boundary is seen whole in at least one. The ffmpeg function re-encodes, so a cut
 * needn't fall on a keyframe and the times are exact.
 */
export function planSegments(durationSec: number, segmentSec: number, overlapSec: number): PlannedSegment[] {
  const step = Math.max(1, Math.floor(segmentSec - overlapSec));
  const starts = [0];
  while (starts[starts.length - 1] + segmentSec < durationSec) starts.push(starts[starts.length - 1] + step);
  return starts.map((startSec, index) => {
    const last = index === starts.length - 1;
    return { index, startSec, endSec: last ? durationSec : Math.min(durationSec, starts[index + 1] + overlapSec), last };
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
