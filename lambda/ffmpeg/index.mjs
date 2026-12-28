// The "ffmpeg" Lambda function: cuts one part of a case video for ilovelawyer-api's video analysis,
// or pulls the sound out of a mov, avi or mkv for AWS Transcribe. Called synchronously by the video
// worker (src/lib/media-lambda.ts), one part per call.
//
// No video is written to disk, /tmp included. ffmpeg reads the original over HTTPS through a
// presigned link (asking S3 for byte ranges, so it starts at the part, not at the top of the file)
// and writes each output to a pipe. This handler streams the pipes to S3: the MP4s as multipart
// uploads, each still frame as its own object, the sound as one object. Only the pieces in transit
// are in memory. MP4 outputs are fragmented (frag_keyframe+empty_moov) because a pipe can't seek
// back to write the index; the sounds are MP3 and Ogg Opus, which need no index.
//
// ffmpeg comes from a layer (a static build at /opt/bin/ffmpeg), FFMPEG_PATH to override.
// The function's role may read the uploads and write only under video-segments/ and
// transcribe-audio/ (infra/video-analysis-queue.yml).
//
// Event, mode "segment":
//   { mode, inputUrl, bucket, startSec, durationSec|null, hasAudio, fps, maxHeight, smallHeight,
//     keys: { video, framesPrefix, audio, small } }
//   -> { frames, bytes: { video, frames, audio, small }, ms }
// Event, mode "audio":
//   { mode, inputUrl, bucket, key } -> { bytes, ms }

import { spawn } from "node:child_process";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";

const FFMPEG = process.env.FFMPEG_PATH || "/opt/bin/ffmpeg";
/** S3 multipart parts: 8 MB each (S3's minimum is 5 MB, except the last). */
const PART_BYTES = 8 * 1024 * 1024;
/** Frames uploaded at once; the frame pipe pauses while this many are in flight. */
const FRAME_UPLOADS = 16;

let s3 = new S3Client({});
/** For the tests: an S3 client stand-in. */
export function useClient(client) {
  s3 = client;
}

/** Streams a pipe to one S3 object: a single PUT when it's small, else a multipart upload, 8 MB at a time. */
export function uploadStream(stream, bucket, key, contentType, client) {
  client ??= s3;
  return new Promise((resolve, reject) => {
    let buffered = [];
    let size = 0;
    let total = 0;
    let uploadId = null;
    const parts = [];
    let chain = Promise.resolve();
    let failed = null;

    const sendPart = (body) => {
      chain = chain.then(async () => {
        if (!uploadId) {
          const created = await client.send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key, ContentType: contentType }));
          uploadId = created.UploadId;
        }
        const number = parts.length + 1;
        const res = await client.send(new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: number, Body: body }));
        parts.push({ ETag: res.ETag, PartNumber: number });
      });
      return chain;
    };
    const fail = (err) => {
      if (failed) return;
      failed = err;
      stream.destroy();
      const abort = uploadId ? client.send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId })).catch(() => {}) : Promise.resolve();
      abort.then(() => reject(err));
    };

    stream.on("data", (chunk) => {
      buffered.push(chunk);
      size += chunk.length;
      total += chunk.length;
      if (size >= PART_BYTES) {
        const body = Buffer.concat(buffered);
        buffered = [];
        size = 0;
        stream.pause();
        sendPart(body).then(() => stream.resume(), fail);
      }
    });
    stream.on("error", fail);
    stream.on("end", () => {
      chain
        .then(async () => {
          const rest = Buffer.concat(buffered);
          if (!uploadId) {
            await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: rest, ContentType: contentType }));
            return;
          }
          if (rest.length) await sendPart(rest);
          await client.send(new CompleteMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId, MultipartUpload: { Parts: parts } }));
        })
        .then(() => resolve(total), fail);
    });
  });
}

/** Splits ffmpeg's MJPEG pipe into single JPEG images (each ends with the FF D9 marker, which can't
 * appear inside the image data) and uploads each as `<prefix><7 digits>.jpg`, from 0000000. */
export function uploadFrames(stream, bucket, prefix, client) {
  client ??= s3;
  return new Promise((resolve, reject) => {
    let pending = Buffer.alloc(0);
    let count = 0;
    let bytes = 0;
    let inFlight = 0;
    let ended = false;
    let failed = null;
    const uploads = [];

    const finish = () => {
      if (failed || !ended || inFlight) return;
      Promise.all(uploads).then(() => resolve({ count, bytes }), reject);
    };
    const put = (image) => {
      const key = `${prefix}${String(count).padStart(7, "0")}.jpg`;
      count += 1;
      bytes += image.length;
      inFlight += 1;
      if (inFlight >= FRAME_UPLOADS) stream.pause();
      const p = client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: image, ContentType: "image/jpeg" })).then(
        () => {
          inFlight -= 1;
          if (inFlight < FRAME_UPLOADS) stream.resume();
          finish();
        },
        (err) => {
          failed = err;
          stream.destroy();
          reject(err);
        },
      );
      uploads.push(p);
    };

    stream.on("data", (chunk) => {
      pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let from = 0;
      for (;;) {
        const end = pending.indexOf(Buffer.from([0xff, 0xd9]), from);
        if (end < 0) break;
        const start = pending.indexOf(Buffer.from([0xff, 0xd8]));
        put(pending.subarray(start >= 0 && start < end ? start : 0, end + 2));
        pending = pending.subarray(end + 2);
        from = 0;
      }
    });
    stream.on("error", (err) => {
      failed = err;
      reject(err);
    });
    stream.on("end", () => {
      ended = true;
      finish();
    });
  });
}

const scale = (height) => `scale=-2:'min(${height},ih)'`;
const fragmented = ["-movflags", "frag_keyframe+empty_moov+default_base_moof", "-f", "mp4"];

/** ffmpeg's arguments for one part: one read and decode of the part, four outputs on pipes 3 to 6. */
export function segmentArgs(event) {
  // -ss and -t before -i: read from the part's start, and only the part, for every output.
  const input = ["-hide_banner", "-nostdin", "-loglevel", "error", "-ss", String(event.startSec),
    ...(event.durationSec != null ? ["-t", String(event.durationSec)] : []), "-i", event.inputUrl];
  const video = [
    "-map", "0:v:0", ...(event.hasAudio ? ["-map", "0:a:0"] : []),
    "-vf", scale(event.maxHeight), "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "5M", "-bufsize", "10M", "-pix_fmt", "yuv420p",
    ...(event.hasAudio ? ["-c:a", "aac", "-b:a", "96k", "-ac", "2", "-ar", "48000"] : []),
    ...fragmented, "pipe:3",
  ];
  const frames = ["-map", "0:v:0", "-vf", `fps=${event.fps},${scale(event.maxHeight)}`, "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:4"];
  if (!event.hasAudio) return [...input, ...video, ...frames];
  const audio = ["-map", "0:a:0", "-vn", "-c:a", "libmp3lame", "-b:a", "128k", "-ac", "2", "-ar", "44100", "-f", "mp3", "pipe:5"];
  const small = [
    "-map", "0:v:0", "-map", "0:a:0", "-vf", scale(event.smallHeight),
    "-c:v", "libx264", "-preset", "veryfast", "-b:v", "400k", "-maxrate", "400k", "-bufsize", "800k", "-pix_fmt", "yuv420p",
    "-c:a", "aac", "-b:a", "64k", "-ac", "2", "-ar", "48000", ...fragmented, "pipe:6",
  ];
  return [...input, ...video, ...frames, ...audio, ...small];
}

/** ffmpeg's arguments to pull the whole sound out for Transcribe: Ogg Opus, mono 16 kHz, on pipe 3. */
export function audioArgs(event) {
  return ["-hide_banner", "-nostdin", "-loglevel", "error", "-i", event.inputUrl, "-map", "0:a:0", "-vn",
    "-c:a", "libopus", "-b:a", "32k", "-ac", "1", "-ar", "16000", "-f", "ogg", "pipe:3"];
}

/** Runs ffmpeg with `pipes` extra output pipes (fd 3 on), handing each to `consume`; resolves with
 * what the consumers resolve with once ffmpeg exits cleanly. */
function runFfmpeg(args, pipes, consume) {
  return new Promise((resolve, reject) => {
    const child = spawn(FFMPEG, args, { stdio: ["ignore", "ignore", "pipe", ...Array(pipes).fill("pipe")] });
    let stderr = "";
    child.stderr.on("data", (d) => {
      stderr = (stderr + d.toString()).slice(-4000);
    });
    const consumers = consume(child.stdio.slice(3));
    const exited = new Promise((done, fail) => {
      child.on("error", fail);
      child.on("close", (code) => (code === 0 ? done() : fail(new Error(`ffmpeg exited with ${code}: ${stderr.trim()}`))));
    });
    Promise.all([exited, ...consumers]).then(([, ...results]) => resolve(results), (err) => {
      child.kill("SIGKILL");
      reject(err);
    });
  });
}

export async function handler(event) {
  const started = Date.now();
  if (event.mode === "audio") {
    const [bytes] = await runFfmpeg(audioArgs(event), 1, ([sound]) => [uploadStream(sound, event.bucket, event.key, "audio/ogg")]);
    const result = { bytes, ms: Date.now() - started };
    // The key and sizes only: never the presigned link, which would let anyone read the original.
    console.log(JSON.stringify({ mode: "audio", key: event.key, ...result }));
    return result;
  }
  const { keys, bucket } = event;
  const pipes = event.hasAudio ? 4 : 2;
  const [video, frames, audio, small] = await runFfmpeg(segmentArgs(event), pipes, ([v, f, a, sm]) => [
    uploadStream(v, bucket, keys.video, "video/mp4"),
    uploadFrames(f, bucket, keys.framesPrefix),
    ...(event.hasAudio ? [uploadStream(a, bucket, keys.audio, "audio/mpeg"), uploadStream(sm, bucket, keys.small, "video/mp4")] : []),
  ]);
  const result = {
    frames: frames.count,
    bytes: { video, frames: frames.bytes, audio: audio ?? 0, small: small ?? 0 },
    ms: Date.now() - started,
  };
  console.log(JSON.stringify({ mode: "segment", key: keys.video, startSec: event.startSec, ...result }));
  return result;
}
