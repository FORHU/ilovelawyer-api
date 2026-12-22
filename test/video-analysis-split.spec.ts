import { expect } from "chai";
import { describe, it } from "mocha";
import { readFileSync } from "fs";
import { join } from "path";
import { formatClock, planSegments, probeWithReader, UnreadableVideoError } from "../src/utils/video-split";
import { audioJobSettings, segmentJobSettings, timecode } from "../src/lib/mediaconvert";
import { contentMatchesExtension } from "../src/utils/upload-content";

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

  it("formats video time as hh:mm:ss, and MediaConvert timecodes as hh:mm:ss:ff", () => {
    expect(formatClock(0)).to.equal("00:00:00");
    expect(formatClock(3725.9)).to.equal("01:02:05");
    expect(timecode(3725.9)).to.equal("01:02:05:00");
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

describe("video splitting: MediaConvert jobs", () => {
  const base = { inputUri: "s3://bucket/docs/cctv.mov", outputUriBase: "s3://bucket/video-segments/doc-1/3", hasAudio: true };

  it("cuts a segment exactly at its start and end, to H.264/AAC in MP4", () => {
    const settings: any = segmentJobSettings({ ...base, startSec: 705, endSec: 945, videoHeight: 480 });
    const input = settings.Inputs[0];
    expect(input).to.include({ FileInput: "s3://bucket/docs/cctv.mov", TimecodeSource: "ZEROBASED" });
    expect(input.InputClippings).to.deep.equal([{ StartTimecode: "00:11:45:00", EndTimecode: "00:15:45:00" }]);
    const group = settings.OutputGroups[0];
    expect(group.OutputGroupSettings.FileGroupSettings.Destination).to.equal("s3://bucket/video-segments/doc-1/3");
    const output = group.Outputs[0];
    expect(output.ContainerSettings.Container).to.equal("MP4");
    expect(output.VideoDescription.CodecSettings.Codec).to.equal("H_264");
    // 480p stays 480p; nothing is scaled up.
    expect(output.VideoDescription.Height).to.equal(undefined);
    expect(output.AudioDescriptions[0].CodecSettings.Codec).to.equal("AAC");
  });

  it("scales pictures taller than 720 down to 720, and leaves sound out of a silent video", () => {
    const settings: any = segmentJobSettings({ ...base, hasAudio: false, startSec: 0, endSec: null, videoHeight: 2160 });
    expect(settings.Inputs[0].InputClippings).to.deep.equal([{ StartTimecode: "00:00:00:00" }]);
    expect(settings.Inputs[0].AudioSelectors).to.equal(undefined);
    expect(settings.OutputGroups[0].Outputs[0].VideoDescription.Height).to.equal(720);
    expect(settings.OutputGroups[0].Outputs[0].AudioDescriptions).to.equal(undefined);
  });

  it("pulls only the sound out to an .m4a for transcription", () => {
    const settings: any = audioJobSettings("s3://bucket/docs/a.mkv", "s3://bucket/transcribe-audio/doc-1-1");
    const output = settings.OutputGroups[0].Outputs[0];
    expect(output.Extension).to.equal("m4a");
    expect(output.VideoDescription).to.equal(undefined);
    expect(output.AudioDescriptions[0].CodecSettings.Codec).to.equal("AAC");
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
