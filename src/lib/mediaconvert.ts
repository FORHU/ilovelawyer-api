import { createHash } from "crypto";
import { CreateJobCommand, GetJobCommand, MediaConvertClient, type CreateJobCommandInput, type JobSettings } from "@aws-sdk/client-mediaconvert";
import { awsCredentials } from "./aws-client-config";
import { AWS_S3_REGION, MEDIACONVERT_QUEUE_ARN, MEDIACONVERT_ROLE_ARN } from "../config";

/** AWS Elemental MediaConvert cuts video and pulls out audio straight from S3 to S3, so no video
 * file is ever written to this app's disk (video analysis). It runs in the bucket's region and
 * reads and writes the bucket as MEDIACONVERT_ROLE_ARN (infra/video-analysis-queue.yml). */
const client = new MediaConvertClient({ region: AWS_S3_REGION, ...awsCredentials });

export type MediaConvertStatus = "SUBMITTED" | "PROGRESSING" | "COMPLETE" | "CANCELED" | "ERROR";

export interface MediaConvertJob {
  id: string;
  status: MediaConvertStatus;
  error: string | null;
}

/** "HH:MM:SS:FF" from seconds (whole frames are 00: cuts are planned on whole seconds). */
export function timecode(totalSec: number): string {
  const s = Math.max(0, Math.floor(totalSec));
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(Math.floor(s / 3600))}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}:00`;
}

/** Output pictures taller than this are scaled down to it (720p); smaller ones keep their size.
 * MediaConvert bills 720p as HD: about $0.015 a minute on demand (Basic tier, AVC, 30 fps or less). */
export const SEGMENT_MAX_HEIGHT = 720;

export interface SegmentCut {
  /** s3:// address of the original video. */
  inputUri: string;
  startSec: number;
  /** Null for the last segment: to the end of the video. */
  endSec: number | null;
  /** s3:// addresses without extensions: MediaConvert adds them. The video becomes
   * `<videoUriBase>.mp4`, the frames `<framesUriBase>.0000000.jpg` and on, and the sound
   * `<audioUriBase>.m4a`. */
  videoUriBase: string;
  framesUriBase: string;
  audioUriBase: string;
  /** `<smallUriBase>.mp4`: a small copy with sound for TwelveLabs Pegasus (SMALL_COPY_*), which
   * chat-wonder's Bedrock backup sends in its request body. Written only when the video has sound. */
  smallUriBase?: string | null;
  hasAudio: boolean;
  /** The original's picture height, when known: taller pictures are scaled down to 720. */
  videoHeight: number | null;
  /** Still frames a second. */
  fps: number;
  /** JPEG quality, 1 to 100. */
  frameQuality: number;
}

/** The small copy for Pegasus: 360p at most, about 400 kbps of picture and 64 kbps of sound, so a
 * 4-minute part (about 14 MB, under 19 MB as base64) fits Pegasus's 25 MB request-body limit.
 * MediaConvert bills it as SD, under the HD rate of the 720p part. */
export const SMALL_COPY_MAX_HEIGHT = 360;
export const SMALL_COPY_VIDEO_BITRATE = 400_000;
const SMALL_AAC = { Codec: "AAC" as const, AacSettings: { Bitrate: 64_000, CodingMode: "CODING_MODE_2_0" as const, SampleRate: 48_000 } };

const AAC = { Codec: "AAC" as const, AacSettings: { Bitrate: 96_000, CodingMode: "CODING_MODE_2_0" as const, SampleRate: 48_000 } };

function fileGroup(name: string, destination: string, output: NonNullable<NonNullable<JobSettings["OutputGroups"]>[number]["Outputs"]>[number]) {
  return { Name: name, OutputGroupSettings: { Type: "FILE_GROUP_SETTINGS" as const, FileGroupSettings: { Destination: destination } }, Outputs: [output] };
}

/** One segment of a video, cut exactly at its start and end, as outputs in S3: the segment as
 * H.264/AAC MP4 (for people and the chat tool), still JPEG frames at `fps` (what the model reads),
 * its sound as .m4a (what the model hears), and, when it has sound, a small low-bitrate copy for
 * Pegasus on the Bedrock backup (smallUriBase). Whatever the original's container or codec. */
export function segmentJobSettings(cut: SegmentCut): JobSettings {
  const scale = cut.videoHeight != null && cut.videoHeight > SEGMENT_MAX_HEIGHT ? { Height: SEGMENT_MAX_HEIGHT } : {};
  return {
    TimecodeConfig: { Source: "ZEROBASED" },
    Inputs: [
      {
        FileInput: cut.inputUri,
        TimecodeSource: "ZEROBASED",
        InputClippings: [{ StartTimecode: timecode(cut.startSec), ...(cut.endSec != null ? { EndTimecode: timecode(cut.endSec) } : {}) }],
        VideoSelector: {},
        ...(cut.hasAudio ? { AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } } } : {}),
      },
    ],
    OutputGroups: [
      fileGroup("Video", cut.videoUriBase, {
        ContainerSettings: { Container: "MP4", Mp4Settings: {} },
        VideoDescription: {
          ...scale,
          CodecSettings: {
            Codec: "H_264",
            H264Settings: { RateControlMode: "QVBR", QvbrSettings: { QvbrQualityLevel: 7 }, MaxBitrate: 5_000_000, SceneChangeDetect: "ENABLED" },
          },
        },
        ...(cut.hasAudio ? { AudioDescriptions: [{ AudioSourceName: "Audio Selector 1", CodecSettings: AAC }] } : {}),
      }),
      // Frame capture must share a job with a regular output (MediaConvert's rule): the MP4 above.
      fileGroup("Frames", cut.framesUriBase, {
        ContainerSettings: { Container: "RAW" },
        VideoDescription: {
          ...scale,
          CodecSettings: {
            Codec: "FRAME_CAPTURE",
            FrameCaptureSettings: { FramerateNumerator: cut.fps, FramerateDenominator: 1, MaxCaptures: 10_000_000, Quality: cut.frameQuality },
          },
        },
      }),
      ...(cut.hasAudio
        ? [fileGroup("Audio", cut.audioUriBase, { Extension: "m4a", ContainerSettings: { Container: "MP4", Mp4Settings: {} }, AudioDescriptions: [{ AudioSourceName: "Audio Selector 1", CodecSettings: AAC }] })]
        : []),
      ...(cut.hasAudio && cut.smallUriBase
        ? [
            fileGroup("Small", cut.smallUriBase, {
              ContainerSettings: { Container: "MP4", Mp4Settings: {} },
              VideoDescription: {
                ...(cut.videoHeight == null || cut.videoHeight > SMALL_COPY_MAX_HEIGHT ? { Height: SMALL_COPY_MAX_HEIGHT } : {}),
                CodecSettings: {
                  Codec: "H_264",
                  H264Settings: { RateControlMode: "CBR", Bitrate: SMALL_COPY_VIDEO_BITRATE },
                },
              },
              AudioDescriptions: [{ AudioSourceName: "Audio Selector 1", CodecSettings: SMALL_AAC }],
            }),
          ]
        : []),
    ],
  };
}

/** The whole audio track as AAC in an .m4a file, for AWS Transcribe (which doesn't take mov, avi
 * or mkv). `outputUriBase` has no extension: MediaConvert adds ".m4a". */
export function audioJobSettings(inputUri: string, outputUriBase: string): JobSettings {
  return {
    Inputs: [{ FileInput: inputUri, AudioSelectors: { "Audio Selector 1": { DefaultSelection: "DEFAULT" } } }],
    OutputGroups: [
      {
        Name: "File Group",
        OutputGroupSettings: { Type: "FILE_GROUP_SETTINGS", FileGroupSettings: { Destination: outputUriBase } },
        Outputs: [
          {
            Extension: "m4a",
            ContainerSettings: { Container: "MP4", Mp4Settings: {} },
            AudioDescriptions: [
              {
                AudioSourceName: "Audio Selector 1",
                CodecSettings: { Codec: "AAC", AacSettings: { Bitrate: 96_000, CodingMode: "CODING_MODE_2_0", SampleRate: 48_000 } },
              },
            ],
          },
        ],
      },
    ],
  };
}

export function isMediaConvertConfigured(): boolean {
  return !!MEDIACONVERT_ROLE_ARN;
}

/** A request token that fits MediaConvert's: the same text always gives the same token, at a
 * fixed 40 characters, whatever the length of the ids and ETag it is made from. */
export function requestTokenFor(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 40);
}

/** Submits a job. `requestToken` (any text; it is hashed with requestTokenFor) makes a repeat of
 * the same request return the same job instead of starting (and paying for) a second one. */
export async function createMediaConvertJob(settings: JobSettings, requestToken: string, tags: Record<string, string> = {}): Promise<string> {
  if (!MEDIACONVERT_ROLE_ARN) throw new Error("MEDIACONVERT_ROLE_ARN is not configured");
  const input: CreateJobCommandInput = {
    Role: MEDIACONVERT_ROLE_ARN,
    Settings: settings,
    ClientRequestToken: requestTokenFor(requestToken),
    UserMetadata: tags,
    ...(MEDIACONVERT_QUEUE_ARN ? { Queue: MEDIACONVERT_QUEUE_ARN } : {}),
  };
  const res = await client.send(new CreateJobCommand(input));
  if (!res.Job?.Id) throw new Error("MediaConvert returned no job id");
  return res.Job.Id;
}

export async function getMediaConvertJob(id: string): Promise<MediaConvertJob> {
  const res = await client.send(new GetJobCommand({ Id: id }));
  const job = res.Job;
  return {
    id,
    status: (job?.Status ?? "ERROR") as MediaConvertStatus,
    error: job?.ErrorMessage ? `${job.ErrorCode ?? ""} ${job.ErrorMessage}`.trim() : null,
  };
}
