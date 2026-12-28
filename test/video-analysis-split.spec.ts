import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { readFileSync } from "fs";
import { join } from "path";
import { formatClock, planSegments, probeWithReader, UnreadableVideoError } from "../src/utils/video-split";
import { MediaLambda, MediaLambdaFunctionError, mediaLambdaTarget } from "../src/lib/media-lambda";
import { contentMatchesExtension } from "../src/utils/upload-content";
import { segmentKeys } from "../src/services/video-analysis.service";

const fixture = (name: string) => readFileSync(join(__dirname, "fixtures", "video", name));

/** Probes a buffer the way probeS3Video probes S3: by ranged reads, counting what was read. */
async function probeBuffer(buf: Buffer) {
  let read = 0;
  const probe = await probeWithReader(buf.length, async (offset, length) => {
    read += length;
    return buf.subarray(offset, offset + length);
  }, "etag");
  return { probe, read };
}

describe("video splitting: planSegments", () => {
  it("cuts a long video into 4-minute segments that overlap by 5 seconds, on whole seconds", () => {
    const segments = planSegments(1200.4, 240, 5);
    expect(segments.map((s) => s.startSec)).to.deep.equal([0, 235, 470, 705, 940, 1175]);
    for (let i = 0; i < segments.length - 1; i++) {
      expect(segments[i].endSec - segments[i].startSec).to.equal(240);
      expect(segments[i].endSec - segments[i + 1].startSec).to.equal(5);
    }
    const last = segments[segments.length - 1];
    expect(last).to.include({ endSec: 1200.4, last: true });
  });

  it("gives a short video one segment, to its end", () => {
    expect(planSegments(90, 240, 5)).to.deep.equal([{ index: 0, startSec: 0, endSec: 90, last: true }]);
  });

  it("formats video time as hh:mm:ss", () => {
    expect(formatClock(0)).to.equal("00:00:00");
    expect(formatClock(3725.9)).to.equal("01:02:05");
  });
});

describe("video splitting: reading a video's header without downloading it", () => {
  it("reads the length and tracks of an mp4 with sound", async () => {
    const { probe } = await probeBuffer(fixture("with-audio.mp4"));
    expect(probe).to.include({ hasVideo: true, hasAudio: true, videoHeight: 120, etag: "etag" });
    expect(probe.durationSec).to.be.closeTo(3, 0.2);
  });

  it("reads an mkv with no sound", async () => {
    const { probe } = await probeBuffer(fixture("no-audio.mkv"));
    expect(probe).to.include({ hasVideo: true, hasAudio: false, videoHeight: 720 });
    expect(probe.durationSec).to.be.closeTo(2, 0.2);
  });

  it("tells an audio-only file from a video", async () => {
    const { probe } = await probeBuffer(fixture("audio-only.m4a"));
    expect(probe).to.include({ hasVideo: false, hasAudio: true });
  });

  it("calls a file with no readable length unreadable", async () => {
    let caught: unknown;
    try {
      await probeBuffer(Buffer.from("this is not a video at all, just some text ".repeat(200)));
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(UnreadableVideoError);
  });

  it("passes an S3 read error on as ours, not as a bad file", async () => {
    let caught: any;
    try {
      await probeWithReader(10_000, async () => {
        throw Object.assign(new Error("SlowDown"), { $metadata: { httpStatusCode: 503 } });
      });
    } catch (err) {
      caught = err;
    }
    expect(caught).not.to.be.instanceOf(UnreadableVideoError);
    expect(caught.$metadata.httpStatusCode).to.equal(503);
  });
});

describe("video splitting: calling the ffmpeg Lambda function", () => {
  let saved: typeof mediaLambdaTarget;
  let sent: any[];
  let answer: { Payload?: Uint8Array; FunctionError?: string };
  beforeEach(() => {
    saved = { ...mediaLambdaTarget };
    sent = [];
    answer = { Payload: Buffer.from(JSON.stringify({ frames: 480, bytes: { video: 1, frames: 1, audio: 1, small: 1 }, ms: 5 })) };
    Object.assign(mediaLambdaTarget, {
      functionName: "ffmpeg",
      bucket: "docs-bucket",
      send: async (command: any) => {
        sent.push({ name: command.input.FunctionName, type: command.input.InvocationType, event: JSON.parse(Buffer.from(command.input.Payload).toString()) });
        return answer;
      },
    });
  });
  afterEach(() => Object.assign(mediaLambdaTarget, saved));

  const cut = {
    inputUrl: "https://signed/docs/cctv.mov",
    startSec: 705,
    durationSec: 240,
    hasAudio: true,
    fps: 2,
    keys: segmentKeys("doc-1", 3),
  };

  it("cuts a part with one call that waits for it: 720p at most, a 360p small copy, into the documents bucket", async () => {
    const result = await MediaLambda.cutSegment(cut);
    expect(result.frames).to.equal(480);
    expect(sent).to.have.length(1);
    expect(sent[0]).to.include({ name: "ffmpeg", type: "RequestResponse" });
    expect(sent[0].event).to.deep.equal({ mode: "segment", bucket: "docs-bucket", maxHeight: 720, smallHeight: 360, ...cut });
  });

  it("pulls only the sound out for transcription", async () => {
    answer = { Payload: Buffer.from(JSON.stringify({ bytes: 10, ms: 5 })) };
    await MediaLambda.extractAudio("https://signed/docs/a.mkv", "transcribe-audio/doc-1-1.ogg");
    expect(sent[0].event).to.deep.equal({ mode: "audio", bucket: "docs-bucket", inputUrl: "https://signed/docs/a.mkv", key: "transcribe-audio/doc-1-1.ogg" });
  });

  it("tells the function's own failure (worth another try) from a call that never got there", async () => {
    answer = { FunctionError: "Unhandled", Payload: Buffer.from(JSON.stringify({ errorMessage: "ffmpeg exited with code 1: Invalid data" })) };
    let caught: any;
    try {
      await MediaLambda.cutSegment(cut);
    } catch (err) {
      caught = err;
    }
    expect(caught).to.be.instanceOf(MediaLambdaFunctionError);
    expect(caught.message).to.equal("ffmpeg exited with code 1: Invalid data");

    mediaLambdaTarget.send = async () => {
      throw new Error("TooManyRequestsException");
    };
    caught = null;
    try {
      await MediaLambda.cutSegment(cut);
    } catch (err) {
      caught = err;
    }
    expect(caught).not.to.be.instanceOf(MediaLambdaFunctionError);
  });

  it("counts as not set up without a function name or a bucket", () => {
    expect(MediaLambda.configured()).to.equal(true);
    mediaLambdaTarget.functionName = "";
    expect(MediaLambda.configured()).to.equal(false);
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

describe("video splitting: where a segment's files are", () => {
  it("names the MP4, the frames, the sound and the small copy under the segment's folder", () => {
    expect(segmentKeys("doc-1", 4)).to.deep.equal({
      video: "video-segments/doc-1/4.mp4",
      framesPrefix: "video-segments/doc-1/4/frames/frame.",
      audio: "video-segments/doc-1/4/audio.mp3",
      small: "video-segments/doc-1/4/small.mp4",
    });
  });
});
