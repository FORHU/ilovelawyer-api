import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import { spawnSync } from "child_process";
import { mkdtempSync, rmSync, existsSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  cutSegment,
  extractAudioToM4a,
  formatClock,
  keyframeTimes,
  planSegments,
  probeVideo,
  sha256File,
  UnreadableVideoError,
} from "../src/utils/video-split";
import { contentMatchesExtension } from "../src/utils/upload-content";

/** Every second of [0, duration] lies in at least one segment, and neighbours overlap. */
function expectCovered(segments: { startSec: number; durationSec: number }[], duration: number, overlap: number) {
  expect(segments[0].startSec).to.equal(0);
  for (let i = 1; i < segments.length; i++) {
    const prevEnd = segments[i - 1].startSec + segments[i - 1].durationSec;
    expect(prevEnd - segments[i].startSec).to.be.closeTo(overlap, 1e-9);
  }
  const last = segments[segments.length - 1];
  expect(last.startSec + last.durationSec).to.be.closeTo(duration, 1e-9);
}

describe("video splitting: planSegments", () => {
  it("cuts a long video into ~4-minute segments on its keyframes, overlapping by a few seconds", () => {
    const keyframes = Array.from({ length: 600 }, (_, i) => i * 2); // every 2 s
    const segments = planSegments(1200, keyframes, 240, 5);
    expect(segments.length).to.be.within(5, 6);
    for (const s of segments) {
      expect(keyframes).to.include(s.startSec);
      expect(s.durationSec).to.be.at.most(240);
    }
    expectCovered(segments, 1200, 5);
  });

  it("gives a short video one segment", () => {
    const segments = planSegments(90, [0, 10, 20], 240, 5);
    expect(segments).to.deep.equal([{ index: 0, startSec: 0, durationSec: 90 }]);
  });

  it("runs a segment to the next keyframe when keyframes are further apart than a segment (CCTV)", () => {
    const keyframes = [0, 600, 1200];
    const segments = planSegments(1500, keyframes, 240, 5);
    expect(segments.map((s) => s.startSec)).to.deep.equal([0, 600, 1200]);
    expect(segments[0].durationSec).to.equal(605);
    expectCovered(segments, 1500, 5);
  });

  it("starts at 0 even when the first keyframe is later", () => {
    const segments = planSegments(500, [3, 200, 400], 240, 5);
    expect(segments[0].startSec).to.equal(0);
  });

  it("formats video time as hh:mm:ss", () => {
    expect(formatClock(0)).to.equal("00:00:00");
    expect(formatClock(3725.9)).to.equal("01:02:05");
  });
});

describe("video uploads: content check for mov, avi and mkv", () => {
  const head = (bytes: number[] | string, pad = 64) => {
    const b = Buffer.alloc(pad);
    (typeof bytes === "string" ? Buffer.from(bytes, "latin1") : Buffer.from(bytes)).copy(b);
    return b;
  };
  it("accepts real signatures", () => {
    expect(contentMatchesExtension("a.mov", head("\0\0\0\x14ftypqt  "))).to.equal(true);
    expect(contentMatchesExtension("a.mov", head("\0\0\0\x08wide"))).to.equal(true);
    expect(contentMatchesExtension("a.avi", head("RIFF\0\0\0\0AVI LIST"))).to.equal(true);
    expect(contentMatchesExtension("a.mkv", head([0x1a, 0x45, 0xdf, 0xa3]))).to.equal(true);
  });
  it("refuses a file that isn't what its extension says", () => {
    expect(contentMatchesExtension("a.mkv", head("%PDF-1.7"))).to.equal(false);
    expect(contentMatchesExtension("a.avi", head("RIFF\0\0\0\0WAVE"))).to.equal(false);
    expect(contentMatchesExtension("a.mov", head("%PDF-1.7"))).to.equal(false);
  });
});

const hasFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;

(hasFfmpeg ? describe : describe.skip)("video splitting with ffmpeg", function () {
  this.timeout(60_000);
  let dir: string;
  let video: string;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "video-split-spec-"));
    video = join(dir, "in.mp4");
    // 50 s at 10 fps with a keyframe every 7 s, and a tone for the audio track.
    const made = spawnSync("ffmpeg", [
      "-v", "error", "-y",
      "-f", "lavfi", "-i", "testsrc=duration=50:size=160x120:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=50",
      "-c:v", "libx264", "-g", "70", "-keyint_min", "70", "-sc_threshold", "0", "-c:a", "aac", "-shortest", video,
    ]);
    if (made.status !== 0) throw new Error(`could not make the test video: ${made.stderr}`);
  });

  after(() => rmSync(dir, { recursive: true, force: true }));

  it("probes duration and streams", async () => {
    const probe = await probeVideo(video);
    expect(probe.durationSec).to.be.closeTo(50, 0.5);
    expect(probe.hasVideo).to.equal(true);
    expect(probe.hasAudio).to.equal(true);
  });

  it("reads keyframes and cuts segments that start on them, at their real length", async () => {
    const keyframes = await keyframeTimes(video);
    expect(keyframes.slice(0, 3)).to.deep.equal([0, 7, 14]);
    const segments = planSegments(50, keyframes, 20, 3);
    expect(segments.map((s) => s.startSec)).to.deep.equal([0, 14, 28, 42]);
    const out = join(dir, "1.mkv");
    const real = await cutSegment(video, segments[1], out);
    expect(existsSync(out)).to.equal(true);
    expect(real).to.be.closeTo(segments[1].durationSec, 1);
  });

  it("pulls the audio track out to M4A for transcription", async () => {
    const out = join(dir, "audio.m4a");
    expect(await extractAudioToM4a(video, out)).to.equal(true);
    const probe = await probeVideo(out);
    expect(probe.hasVideo).to.equal(false);
    expect(probe.hasAudio).to.equal(true);
  });

  it("hashes the original with SHA-256", async () => {
    const digest = await sha256File(video);
    expect(digest).to.match(/^[0-9a-f]{64}$/);
  });

  it("calls a file ffprobe can't read unreadable (a permanent failure)", async () => {
    const bad = join(dir, "bad.mkv");
    require("fs").writeFileSync(bad, "not a video at all");
    let caught: unknown;
    try {
      await probeVideo(bad);
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(UnreadableVideoError);
  });
});
