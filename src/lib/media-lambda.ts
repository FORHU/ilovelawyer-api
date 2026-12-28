import { createHash } from "crypto";
import { InvokeCommand, LambdaClient } from "@aws-sdk/client-lambda";
import { awsCredentials } from "./aws-client-config";
import { AWS_S3_BUCKET, AWS_S3_REGION, VIDEO_MEDIA_LAMBDA } from "../config";

/** The "ffmpeg" Lambda function (lambda/ffmpeg) cuts video and pulls out sound, reading the original
 * through a presigned link and writing straight to S3, so no video is ever written to this app's
 * disk or the function's. It runs in the bucket's region, and is called synchronously: a part's
 * answer comes back once it's cut. */
const client = new LambdaClient({
  region: AWS_S3_REGION,
  ...awsCredentials,
  // A part can take minutes; the function's own timeout (15 minutes) ends it first.
  requestHandler: { requestTimeout: 16 * 60_000, connectionTimeout: 10_000 },
  maxAttempts: 1,
});

/** Where calls go: the function and the bucket it writes to. An object, so the spec can point them
 * elsewhere. */
export const mediaLambdaTarget = {
  functionName: VIDEO_MEDIA_LAMBDA,
  bucket: AWS_S3_BUCKET,
  send: (command: InvokeCommand) => client.send(command),
};

/** Output pictures taller than this are scaled down to it (720p); smaller ones keep their size. */
export const SEGMENT_MAX_HEIGHT = 720;
/** The small copy for Pegasus: 360p at most, about 400 kbps of picture and 64 kbps of sound, so a
 * 4-minute part (about 14 MB, under 19 MB as base64) fits Pegasus's 25 MB request-body limit. */
export const SMALL_COPY_MAX_HEIGHT = 360;

export interface SegmentCut {
  /** A presigned GET link to the original, valid while the part is cut. */
  inputUrl: string;
  startSec: number;
  /** Null for the last segment: to the end of the video. */
  durationSec: number | null;
  hasAudio: boolean;
  /** Still frames a second. */
  fps: number;
  /** Keys to write: the MP4, the frames' prefix (frames are `<prefix><7 digits>.jpg` from 0), and,
   * with sound, the MP3 and the small copy. */
  keys: { video: string; framesPrefix: string; audio: string; small: string };
}

export interface SegmentCutResult {
  frames: number;
  bytes: { video: number; frames: number; audio: number; small: number };
  ms: number;
}

/** The function failed on this input (ffmpeg couldn't read or cut it): worth another try or two,
 * then the cut fails for good. Anything else (throttling, a timeout, a network error) is a problem
 * reaching the function, retried later without counting as a try. */
export class MediaLambdaFunctionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaLambdaFunctionError";
  }
}

export function isMediaLambdaConfigured(): boolean {
  return !!mediaLambdaTarget.functionName && !!mediaLambdaTarget.bucket;
}

/** Calls the function and returns its answer. Throws MediaLambdaFunctionError when the function
 * itself failed, and the SDK's error when it couldn't be reached. */
export async function invokeMediaLambda<T>(event: Record<string, unknown>): Promise<T> {
  const { functionName } = mediaLambdaTarget;
  if (!functionName) throw new Error("VIDEO_MEDIA_LAMBDA is not configured");
  const res = await mediaLambdaTarget.send(
    new InvokeCommand({ FunctionName: functionName, InvocationType: "RequestResponse", Payload: Buffer.from(JSON.stringify(event)) }),
  );
  const text = res.Payload ? Buffer.from(res.Payload).toString("utf8") : "";
  if (res.FunctionError) {
    let message = text;
    try {
      const body = JSON.parse(text) as { errorMessage?: string };
      message = body.errorMessage ?? text;
    } catch {
      // the payload isn't JSON: keep it as it is
    }
    throw new MediaLambdaFunctionError(message.slice(0, 2000) || res.FunctionError);
  }
  return JSON.parse(text) as T;
}

/** The two calls, as one object so the specs can replace them. */
export const MediaLambda = {
  /** Has the function cut one segment into its outputs (see lambda/ffmpeg/index.mjs). */
  cutSegment(cut: SegmentCut): Promise<SegmentCutResult> {
    return invokeMediaLambda<SegmentCutResult>({
      mode: "segment",
      bucket: mediaLambdaTarget.bucket,
      maxHeight: SEGMENT_MAX_HEIGHT,
      smallHeight: SMALL_COPY_MAX_HEIGHT,
      ...cut,
    });
  },
  /** Has the function pull a video's whole sound out to `key` as Ogg Opus, for AWS Transcribe. */
  extractAudio(inputUrl: string, key: string): Promise<{ bytes: number; ms: number }> {
    return invokeMediaLambda({ mode: "audio", bucket: mediaLambdaTarget.bucket, inputUrl, key });
  },
  configured: isMediaLambdaConfigured,
};

/** A short, stable name from any text (the same text always gives the same 40 characters). */
export function requestTokenFor(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 40);
}
