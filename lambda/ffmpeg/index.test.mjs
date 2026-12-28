// node --test lambda/ffmpeg/index.test.mjs. Runs the handler with the ffmpeg on this machine
// (FFMPEG_PATH, default "ffmpeg"), a test video served over HTTP, and an in-memory S3 stand-in.
// Skipped when no ffmpeg is found.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.FFMPEG_PATH ||= "ffmpeg";
const { handler, useClient, segmentArgs } = await import("./index.mjs");
const hasFfmpeg = spawnSync(process.env.FFMPEG_PATH, ["-version"]).status === 0;

/** An S3 stand-in that keeps every object, single PUT or multipart, in memory. */
function memoryS3() {
  const objects = new Map();
  const uploads = new Map();
  let id = 0;
  return {
    objects,
    async send(cmd) {
      const name = cmd.constructor.name;
      const i = cmd.input;
      if (name === "PutObjectCommand") objects.set(i.Key, Buffer.from(i.Body));
      else if (name === "CreateMultipartUploadCommand") {
        id += 1;
        uploads.set(String(id), []);
        return { UploadId: String(id) };
      } else if (name === "UploadPartCommand") {
        uploads.get(i.UploadId)[i.PartNumber - 1] = Buffer.from(i.Body);
        return { ETag: `"${i.PartNumber}"` };
      } else if (name === "CompleteMultipartUploadCommand") objects.set(i.Key, Buffer.concat(uploads.get(i.UploadId)));
      return {};
    },
  };
}

/** Serves `file` with byte-range support, as S3 does through a presigned link. */
function serve(file) {
  const data = readFileSync(file);
  const server = createServer((req, res) => {
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    if (!range) {
      res.writeHead(200, { "Content-Length": data.length, "Accept-Ranges": "bytes" });
      return res.end(data);
    }
    const start = Number(range[1]);
    const end = range[2] ? Number(range[2]) : data.length - 1;
    res.writeHead(206, { "Content-Range": `bytes ${start}-${end}/${data.length}`, "Content-Length": end - start + 1, "Accept-Ranges": "bytes" });
    res.end(data.subarray(start, end + 1));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}/v` })));
}

function probe(buffer, dir, name) {
  const path = join(dir, name);
  writeFileSync(path, buffer);
  const out = execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,height", "-of", "json", path]);
  return JSON.parse(out.toString());
}

test("cuts a part into an MP4, frames at 2 a second, MP3 sound and the small copy, all in S3", { skip: !hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ffmpeg-lambda-"));
  try {
    const source = join(dir, "source.mp4");
    execFileSync(process.env.FFMPEG_PATH, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=1920x1080:rate=30:duration=20",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=20", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source]);
    const { server, url } = await serve(source);
    const s3 = memoryS3();
    useClient(s3);
    try {
      const keys = { video: "video-segments/d/1.mp4", framesPrefix: "video-segments/d/1/frames/frame.", audio: "video-segments/d/1/audio.mp3", small: "video-segments/d/1/small.mp4" };
      const out = await handler({ mode: "segment", inputUrl: url, bucket: "b", startSec: 5, durationSec: 10, hasAudio: true, fps: 2, maxHeight: 720, smallHeight: 360, keys });
      assert.ok(out.frames >= 19 && out.frames <= 21, `frames: ${out.frames}`);
      assert.ok(s3.objects.has("video-segments/d/1/frames/frame.0000000.jpg"));
      const frame = s3.objects.get("video-segments/d/1/frames/frame.0000000.jpg");
      assert.equal(frame[0], 0xff);
      assert.equal(frame[1], 0xd8);
      const video = probe(s3.objects.get(keys.video), dir, "v.mp4");
      assert.equal(video.streams.find((x) => x.codec_type === "video").height, 720);
      assert.ok(Math.abs(Number(video.format.duration) - 10) < 0.6, video.format.duration);
      const small = probe(s3.objects.get(keys.small), dir, "s.mp4");
      assert.equal(small.streams.find((x) => x.codec_type === "video").height, 360);
      assert.ok(small.streams.some((x) => x.codec_type === "audio"));
      const audio = probe(s3.objects.get(keys.audio), dir, "a.mp3");
      assert.ok(Math.abs(Number(audio.format.duration) - 10) < 0.6, audio.format.duration);
      assert.equal(out.bytes.small, s3.objects.get(keys.small).length);
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a video without sound gets the MP4 and the frames only", { skip: !hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ffmpeg-lambda-"));
  try {
    const source = join(dir, "silent.mkv");
    execFileSync(process.env.FFMPEG_PATH, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=25:duration=6", "-c:v", "libx264", "-preset", "ultrafast", source]);
    const { server, url } = await serve(source);
    const s3 = memoryS3();
    useClient(s3);
    try {
      const keys = { video: "v.mp4", framesPrefix: "f.", audio: "a.mp3", small: "s.mp4" };
      const out = await handler({ mode: "segment", inputUrl: url, bucket: "b", startSec: 0, durationSec: null, hasAudio: false, fps: 2, maxHeight: 720, smallHeight: 360, keys });
      assert.ok(out.frames >= 11 && out.frames <= 13, `frames: ${out.frames}`);
      assert.deepEqual([...s3.objects.keys()].filter((k) => !k.startsWith("f.")), ["v.mp4"]);
      // 360p stays 360p: nothing is scaled up.
      assert.equal(probe(s3.objects.get("v.mp4"), dir, "v.mp4").streams[0].height, 360);
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pulls the whole sound out as Ogg Opus for Transcribe", { skip: !hasFfmpeg }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ffmpeg-lambda-"));
  try {
    const source = join(dir, "clip.mov");
    execFileSync(process.env.FFMPEG_PATH, ["-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=25:duration=8",
      "-f", "lavfi", "-i", "sine=duration=8", "-c:v", "libx264", "-preset", "ultrafast", "-c:a", "aac", "-shortest", source]);
    const { server, url } = await serve(source);
    const s3 = memoryS3();
    useClient(s3);
    try {
      const out = await handler({ mode: "audio", inputUrl: url, bucket: "b", key: "transcribe-audio/d-1.ogg" });
      const sound = probe(s3.objects.get("transcribe-audio/d-1.ogg"), dir, "a.ogg");
      assert.deepEqual(sound.streams.map((x) => x.codec_type), ["audio"]);
      assert.ok(Math.abs(Number(sound.format.duration) - 8) < 0.6);
      assert.equal(out.bytes, statSync(join(dir, "a.ogg")).size);
    } finally {
      server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reads from the part's start and only as long as the part, and leaves sound out of a silent video", () => {
  const args = segmentArgs({ inputUrl: "https://signed", startSec: 235, durationSec: 240, hasAudio: false, fps: 2, maxHeight: 720, smallHeight: 360 });
  assert.deepEqual(args.slice(4, 10), ["-ss", "235", "-t", "240", "-i", "https://signed"]);
  assert.ok(!args.includes("0:a:0"));
  assert.ok(args.includes("pipe:3") && args.includes("pipe:4") && !args.includes("pipe:5"));
});
