import { expect } from "chai";
import { describe, it } from "mocha";
import { readFileSync } from "fs";
import { join } from "path";
import { formatClock, planSegments, probeWithReader, UnreadableVideoError } from "../src/utils/video-split";
import { audioJobSettings, segmentJobSettings, timecode } from "../src/lib/mediaconvert";
import { contentMatchesExtension } from "../src/utils/upload-content";
import { frameRange, segmentKeys } from "../src/services/video-analysis.service";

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
  const base = {
    inputUri: "s3://bucket/docs/cctv.mov",
    videoUriBase: "s3://bucket/video-segments/doc-1/3",
    framesUriBase: "s3://bucket/video-segments/doc-1/3/frames/frame",
    audioUriBase: "s3://bucket/video-segments/doc-1/3/audio",
    hasAudio: true,
    fps: 2,
    frameQuality: 80,
  };
  const group = (settings: any, name: string) => settings.OutputGroups.find((g: any) => g.Name === name);

  it("cuts a segment exactly at its start and end, to an MP4, still frames and its sound", () => {
    const settings: any = segmentJobSettings({ ...base, startSec: 705, endSec: 945, videoHeight: 480 });
    const input = settings.Inputs[0];
    expect(input).to.include({ FileInput: "s3://bucket/docs/cctv.mov", TimecodeSource: "ZEROBASED" });
    expect(input.InputClippings).to.deep.equal([{ StartTimecode: "00:11:45:00", EndTimecode: "00:15:45:00" }]);
    expect(settings.OutputGroups.map((g: any) => g.Name)).to.deep.equal(["Video", "Frames", "Audio"]);

    const video = group(settings, "Video");
    expect(video.OutputGroupSettings.FileGroupSettings.Destination).to.equal("s3://bucket/video-segments/doc-1/3");
    expect(video.Outputs[0].ContainerSettings.Container).to.equal("MP4");
    expect(video.Outputs[0].VideoDescription.CodecSettings.Codec).to.equal("H_264");
    // 480p stays 480p; nothing is scaled up.
    expect(video.Outputs[0].VideoDescription.Height).to.equal(undefined);

    const frames = group(settings, "Frames");
    expect(frames.OutputGroupSettings.FileGroupSettings.Destination).to.equal("s3://bucket/video-segments/doc-1/3/frames/frame");
    expect(frames.Outputs[0].ContainerSettings.Container).to.equal("RAW");
    expect(frames.Outputs[0].VideoDescription.CodecSettings).to.deep.equal({
      Codec: "FRAME_CAPTURE",
      FrameCaptureSettings: { FramerateNumerator: 2, FramerateDenominator: 1, MaxCaptures: 10_000_000, Quality: 80 },
    });

    const audio = group(settings, "Audio");
    expect(audio.OutputGroupSettings.FileGroupSettings.Destination).to.equal("s3://bucket/video-segments/doc-1/3/audio");
    expect(audio.Outputs[0].Extension).to.equal("m4a");
    expect(audio.Outputs[0].VideoDescription).to.equal(undefined);
  });

  it("writes a small copy with sound for Pegasus, at 360p and a low bitrate, only when the video has sound", () => {
    const settings: any = segmentJobSettings({ ...base, smallUriBase: "s3://bucket/video-segments/doc-1/3/small", startSec: 0, endSec: 240, videoHeight: 1080 });
    expect(settings.OutputGroups.map((g: any) => g.Name)).to.deep.equal(["Video", "Frames", "Audio", "Small"]);
    const small = group(settings, "Small");
    expect(small.OutputGroupSettings.FileGroupSettings.Destination).to.equal("s3://bucket/video-segments/doc-1/3/small");
    const out = small.Outputs[0];
    expect(out.ContainerSettings.Container).to.equal("MP4");
    expect(out.VideoDescription.Height).to.equal(360);
    expect(out.VideoDescription.CodecSettings.H264Settings).to.deep.equal({ RateControlMode: "CBR", Bitrate: 400_000 });
    expect(out.AudioDescriptions[0].CodecSettings.AacSettings.Bitrate).to.equal(64_000);
    // 4 minutes at about 464 kbps is about 14 MB: under Pegasus's 25 MB of base64.
    expect(((400_000 + 64_000) * 240) / 8 * (4 / 3)).to.be.below(25 * 1024 * 1024);
    const silent: any = segmentJobSettings({ ...base, hasAudio: false, smallUriBase: "s3://bucket/x/small", startSec: 0, endSec: 240, videoHeight: 1080 });
    expect(silent.OutputGroups.map((g: any) => g.Name)).to.deep.equal(["Video", "Frames"]);
  });

  it("scales pictures taller than 720 down to 720, and leaves sound out of a silent video", () => {
    const settings: any = segmentJobSettings({ ...base, hasAudio: false, startSec: 0, endSec: null, videoHeight: 2160 });
    expect(settings.Inputs[0].InputClippings).to.deep.equal([{ StartTimecode: "00:00:00:00" }]);
    expect(settings.Inputs[0].AudioSelectors).to.equal(undefined);
    expect(settings.OutputGroups.map((g: any) => g.Name)).to.deep.equal(["Video", "Frames"]);
    expect(group(settings, "Video").Outputs[0].VideoDescription.Height).to.equal(720);
    expect(group(settings, "Frames").Outputs[0].VideoDescription.Height).to.equal(720);
    expect(group(settings, "Video").Outputs[0].AudioDescriptions).to.equal(undefined);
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

describe("video splitting: where a segment's files are", () => {
  it("names the MP4, the frames and the sound under the segment's folder", () => {
    expect(segmentKeys("doc-1", 4)).to.include({
      video: "video-segments/doc-1/4.mp4",
      framesPrefix: "video-segments/doc-1/4/frames/frame.",
      audio: "video-segments/doc-1/4/audio.m4a",
    });
  });

  it("counts the frames MediaConvert numbered, whichever number it started from", () => {
    const prefix = "video-segments/doc-1/4/frames/frame.";
    const keys = ["0000001", "0000002", "0000003"].map((n) => `${prefix}${n}.jpg`).concat(["video-segments/doc-1/4/audio.m4a"]);
    expect(frameRange(keys, prefix)).to.deep.equal({ first: 1, count: 3 });
    expect(frameRange([], prefix)).to.deep.equal({ first: 0, count: 0 });
  });
});
