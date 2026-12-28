import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import axios from "axios";
import prisma from "../src/lib/prisma";
import * as sqs from "../src/lib/sqs";
import * as s3 from "../src/utils/s3";
import * as videoSplit from "../src/utils/video-split";
import { MediaLambda, MediaLambdaFunctionError, requestTokenFor } from "../src/lib/media-lambda";
import * as callbackScope from "../src/services/case-document-callback-scope.service";
import * as transcription from "../src/services/transcription.service";
import { failureReasonOf, transcribeExtractedAudio } from "../src/services/document-extraction.service";
import * as cwVideo from "../src/utils/chat-wonder-video";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import LlmUsageSvc from "../src/services/llm-usage.service";
import VideoAnalysisRepo from "../src/repositories/video-analysis.repository";
import VideoAnalysisSvc, {
  estimateVideoCostUsd,
  isBigVideo,
  framesInRange,
  isVideoDocument,
  overMonthlyLimit,
  prefixPages,
  retryDelaySeconds,
  segmentKeys,
  segmentPageText,
  transcriptLinesBetween,
} from "../src/services/video-analysis.service";
import VideoAnalysisQueue, { visibilityLeftS } from "../src/queues/video-analysis.queue";
import ConsentSvc from "../src/services/consent.service";
import ConsentRepo from "../src/repositories/consent.repository";
import { contentMatchesExtension } from "../src/utils/upload-content";
import TenantSettingSvc from "../src/services/tenant-setting.service";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import { estimateCostUsd } from "../src/constants/llm-pricing.constants";
import { VIDEO_USAGE_FEATURE, VIDEO_MAX_ATTEMPTS } from "../src/constants/video-analysis.constants";
import { updateTenantSettingsSchema } from "../src/validation/admin.validation";
import { validatePolicy, OPENAI_MODELS } from "../src/services/ai-model-policy.service";
import { purgeLeftoverTranscribeAudio, purgeOrphanVideoSegments } from "../src/queues/file-cleanup.queue";

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Saves the named properties of each object and puts them back after each test. */
function stashAll(entries: [object, string[]][]) {
  const saved = entries.map(([obj, keys]) => [obj, keys.map((k) => [k, (obj as any)[k]])] as const);
  return () => {
    for (const [obj, pairs] of saved) for (const [k, v] of pairs) (obj as any)[k] = v;
  };
}

describe("video analysis: pricing and estimates", () => {
  it("prices gpt-6.3-astra at the standard rate up to 272,000 input tokens", () => {
    const cost = estimateCostUsd("gpt-6.3-astra", { inputTokens: 100_000, outputTokens: 10_000, cachedInputTokens: 0 });
    expect(cost).to.be.closeTo(0.8 + 0.4, 1e-9);
  });

  it("bills a request over 272,000 input tokens whole at the long-context rate", () => {
    const cost = estimateCostUsd("gpt-6.3-astra", { inputTokens: 300_000, outputTokens: 10_000, cachedInputTokens: 100_000 });
    // 200k uncached at $16, 100k cached at $0.80, 10k out at $60.
    expect(cost).to.be.closeTo(3.2 + 0.08 + 0.6, 1e-9);
  });

  it("prices each reported row at its own tier, not by a sum of several calls", () => {
    // Three calls of 120k each: under the line one by one, though 360k together.
    expect(estimateCostUsd("gpt-6.3-astra", { inputTokens: 360_000, outputTokens: 0, longContext: false })).to.be.closeTo(2.88, 1e-9);
    expect(estimateCostUsd("gpt-6.3-astra", { inputTokens: 100_000, outputTokens: 0, longContext: true })).to.be.closeTo(1.6, 1e-9);
  });

  it("estimates about $0.40 a minute and calls a video over the threshold big", () => {
    expect(estimateVideoCostUsd(60 * 60)).to.equal(24);
    expect(isBigVideo(estimateVideoCostUsd(60 * 60))).to.equal(false);
    expect(isBigVideo(estimateVideoCostUsd(2 * 60 * 60))).to.equal(true);
  });

  it("waits 1 min, 5 min, 30 min, then 2 h between attempts, or longer when asked", () => {
    expect([1, 2, 3, 4].map((a) => retryDelaySeconds(a, null))).to.deep.equal([60, 300, 1800, 7200]);
    expect(retryDelaySeconds(1, 600)).to.equal(600);
  });

  it("knows which media has a picture", () => {
    expect(isVideoDocument("video/quicktime", "clip.mov")).to.equal(true);
    expect(isVideoDocument(null, "cctv.AVI")).to.equal(true);
    expect(isVideoDocument("audio/mpeg", "memo.mp3")).to.equal(false);
  });

  it("puts the analysis first, then each part's timeline in order", () => {
    const pages = prefixPages("The analysis.", [
      { segmentIndex: 0, startSec: 0, endSec: 245, timeline: "first" },
      { segmentIndex: 1, startSec: 240, endSec: 400, timeline: "second" },
    ]);
    expect(pages).to.have.length(3);
    expect(pages[0].text).to.contain("The analysis.");
    expect(pages[1].text).to.contain("Video segment 1 of 2, 00:00:00 to 00:04:05").and.to.contain("first");
    expect(pages[2].text).to.contain("00:04:00 to 00:06:40");
  });
});

describe("video analysis: LLM usage", () => {
  let rows: any[];
  let restore: () => void;

  beforeEach(() => {
    rows = [];
    restore = stashAll([[LlmUsageRepo, ["create", "createOnce"]], [axios, ["post"]]]);
    (LlmUsageRepo as any).create = async (data: object) => {
      rows.push(data);
      return data;
    };
    (LlmUsageRepo as any).createOnce = async (data: any) => {
      if (rows.some((r) => r.videoCallKey === data.videoCallKey)) return false;
      rows.push(data);
      return true;
    };
  });
  afterEach(() => restore());

  const usage = (input: number, output: number) => ({ model: "gpt-6.3-astra", prompt_tokens: input, completion_tokens: output });

  it("records a segment call under documentVideoAnalyze, charged to the document's owner", async () => {
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "00:00:05 a car stops", usage: usage(50_000, 2_000) } });
    const result = await cwVideo.analyzeVideoSegment(
      { media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "cctv.mp4" },
      { organizationId: "org-1", caseId: "case-1" },
    );
    await tick();
    expect(result.status).to.equal("ok");
    expect(result.value).to.deep.equal({ timeline: "00:00:05 a car stops", provider: "openai", hasSoundNotes: null, soundNotes: null });
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ feature: VIDEO_USAGE_FEATURE, model: "gpt-6.3-astra", chargedToUser: true, organizationId: "org-1", caseId: "case-1", source: "REPORTED" });
    expect(result.totals.tokensIn).to.equal(50_000);
  });

  it("prices a call's usage row by row, as chat-wonder splits it by tier, in the totals and the ledger", async () => {
    (axios as any).post = async () => ({
      data: {
        status: "ok", timeline: "t",
        usage: {
          model: "gpt-6.3-astra", prompt_tokens: 400_000, completion_tokens: 0,
          by_model: [
            { model: "gpt-6.3-astra", prompt_tokens: 300_000, completion_tokens: 0, calls: 1, long_context: true },
            { model: "gpt-6.3-astra", prompt_tokens: 100_000, completion_tokens: 0, calls: 2, long_context: false },
          ],
        },
      },
    });
    const result = await cwVideo.analyzeVideoSegment(
      { media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 1, fps: 2, hasAudio: false, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "a.mp4" },
      { organizationId: "org-1", caseId: "case-1" },
    );
    await tick();
    // 300k at $16 plus 100k at $8, never all 400k at the long-context rate.
    expect(result.totals.costUsd).to.be.closeTo(4.8 + 0.8, 1e-9);
    expect(rows.map((r) => r.estimatedCostUsd)).to.deep.equal([4.8, 0.8]);
  });

  it("records a part made on the Bedrock backup, with Pegasus priced by the seconds of video it read", async () => {
    (axios as any).post = async () => ({
      data: {
        status: "ok", timeline: "(Made on the backup: ...)\n\n[00:00:30] A car brakes.", provider: "bedrock", sound: true,
        sound_notes: "[00:00:30] (sound) A loud bang",
        usage: {
          model: "bedrock/global.openai.gpt-6.3-astra", prompt_tokens: 96_000, completion_tokens: 1_000,
          by_model: [
            { model: "bedrock/global.openai.gpt-6.3-astra", prompt_tokens: 96_000, completion_tokens: 1_000, calls: 2, long_context: false },
            { model: "bedrock/global.twelvelabs.pegasus-1-5-v1:0", prompt_tokens: 0, completion_tokens: 180, calls: 1, video_seconds: 240 },
          ],
        },
      },
    });
    const result = await cwVideo.analyzeVideoSegment(
      { media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "a.mp4" },
      { organizationId: "org-1" },
    );
    await tick();
    expect(result.value).to.deep.equal({
      timeline: "(Made on the backup: ...)\n\n[00:00:30] A car brakes.", provider: "bedrock", hasSoundNotes: true, soundNotes: "[00:00:30] (sound) A loud bang",
    });
    const pegasus = rows.find((r) => r.model === "bedrock/global.twelvelabs.pegasus-1-5-v1:0");
    expect(pegasus).to.include({ provider: "BEDROCK", feature: VIDEO_USAGE_FEATURE, videoSeconds: 240, inputTokens: 0, outputTokens: 180, chargedToUser: true });
    expect(pegasus.estimatedCostUsd).to.be.closeTo(240 * 0.00049 + 180 * 7.5 / 1e6, 1e-9);
    const astra = rows.find((r) => r.model === "bedrock/global.openai.gpt-6.3-astra");
    expect(astra).to.include({ provider: "BEDROCK", videoSeconds: null });
    expect(astra.estimatedCostUsd).to.be.closeTo(96_000 * 8 / 1e6 + 1_000 * 40 / 1e6, 1e-9);
    // The job's totals include Pegasus too.
    expect(result.totals.costUsd).to.be.closeTo(pegasus.estimatedCostUsd + astra.estimatedCostUsd, 1e-9);
  });

  it("prices Pegasus per second on its Global and US profiles, and the backup's long parts at the long-context rate", () => {
    for (const model of ["bedrock/global.twelvelabs.pegasus-1-5-v1:0", "bedrock/us.twelvelabs.pegasus-1-5-v1:0"]) {
      expect(estimateCostUsd(model, { inputTokens: 0, outputTokens: 1_000_000, videoSeconds: 3600 })).to.be.closeTo(3600 * 0.00049 + 7.5, 1e-9);
    }
    expect(estimateCostUsd("bedrock/global.openai.gpt-6.3-astra", { inputTokens: 300_000, outputTokens: 0, longContext: true })).to.be.closeTo(300_000 * 16 / 1e6, 1e-9);
    // A model priced by tokens ignores video seconds.
    expect(estimateCostUsd("gpt-6.3-astra", { inputTokens: 1_000_000, outputTokens: 0, longContext: false, videoSeconds: 999 })).to.be.closeTo(8, 1e-9);
  });

  it("records retries after a bad model output too, but not charged to the user", async () => {
    (axios as any).post = async () => ({
      data: { status: "ok", timeline: "t", usage: usage(50_000, 2_000), uncharged_usage: usage(40_000, 100) },
    });
    const result = await cwVideo.analyzeVideoSegment({ media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
    await tick();
    expect(rows).to.have.length(2);
    expect(rows.map((r) => r.chargedToUser)).to.deep.equal([true, false]);
    expect(rows[1].estimatedCostUsd).to.be.greaterThan(0);
    // The job's totals count every call, retries included: a retried call still costs money.
    expect(result.totals.tokensIn).to.equal(90_000);
  });

  it("answers retry_later (never throws) when chat-wonder can't be reached, and still records the call", async () => {
    (axios as any).post = async () => {
      throw Object.assign(new Error("503"), { response: { headers: { "retry-after": "120" } } });
    };
    const result = await cwVideo.analyzeVideoSegment({ media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
    await tick();
    expect(result.status).to.equal("retry_later");
    expect(result.retryAfterS).to.equal(120);
    expect(rows).to.have.length(1);
    expect(rows[0].success).to.equal(false);
  });

  it("records a call once when chat-wonder replays its answer to a retry, and a new run apart", async () => {
    const media = { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null };
    const req = { media, index: 0, startSec: 0, endSec: 240, filename: "a.mp4", idempotencyKey: "job-1:0" };
    // The first answer timed out here, though chat-wonder finished: only an uncharged guess is kept.
    (axios as any).post = async () => {
      throw new Error("timeout of 900000ms exceeded");
    };
    await cwVideo.analyzeVideoSegment(req, {});
    await tick();
    expect(rows.map((r) => [r.source, r.chargedToUser])).to.deep.equal([["ESTIMATED", false]]);
    // The retry gets the stored answer back, with that run's usage: charged, once.
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "t", usage: usage(50_000, 2_000), call_id: "run-a", replayed: true } });
    await cwVideo.analyzeVideoSegment(req, {});
    await cwVideo.analyzeVideoSegment(req, {});
    await tick();
    const charged = rows.filter((r) => r.chargedToUser);
    expect(charged).to.have.length(1);
    expect(charged[0]).to.include({ source: "REPORTED", inputTokens: 50_000, videoCallKey: "job-1:0:run-a:charged:0" });
    // A new run under the same key (after a failed attempt) is its own call.
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "t", usage: usage(10_000, 100), call_id: "run-b" } });
    await cwVideo.analyzeVideoSegment(req, {});
    await tick();
    expect(rows.filter((r) => r.chargedToUser).map((r) => r.videoCallKey)).to.deep.equal(["job-1:0:run-a:charged:0", "job-1:0:run-b:charged:0"]);
  });

  it("treats an empty timeline as a bad answer to retry, not a result", async () => {
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "  ", usage: usage(1, 1) } });
    const result = await cwVideo.analyzeVideoSegment({ media: { caseDocumentId: "d", segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null }, index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
    expect(result.status).to.equal("retry_later");
  });

  it("passes chat-wonder's permanent_failure on", async () => {
    (axios as any).post = async () => ({ data: { status: "permanent_failure", error: "no access to gpt-6.3-astra", usage: usage(0, 0) } });
    const result = await cwVideo.finalVideoAnalysis({ timelines: [], transcript: "", caseContext: "", media: [], filename: "a.mp4" }, {});
    expect(result.status).to.equal("permanent_failure");
    expect(result.error).to.equal("no access to gpt-6.3-astra");
  });

  it("defaults a ledger row to charged", async () => {
    LlmUsageSvc.record({ provider: "OPENAI", feature: "x", source: "REPORTED", inputTokens: 1, outputTokens: 1 });
    LlmUsageSvc.record({ provider: "OPENAI", feature: "x", source: "REPORTED", inputTokens: 1, outputTokens: 1, chargedToUser: false });
    await tick();
    expect(rows.map((r) => r.chargedToUser)).to.deep.equal([true, false]);
  });

  it("leaves uncharged rows out of what a case and a user are charged", async () => {
    const wheres: any[] = [];
    const restoreAgg = stashAll([[prisma.llmUsage, ["aggregate"]]]);
    (prisma.llmUsage as any).aggregate = async (args: any) => {
      wheres.push(args.where);
      return { _sum: { estimatedCostUsd: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 } };
    };
    try {
      await LlmUsageRepo.sumCostUsd("case-1");
      await LlmUsageRepo.chatWonderSpend("user-1");
    } finally {
      restoreAgg();
    }
    expect(wheres.every((w) => w.chargedToUser === true)).to.equal(true);
  });
});

describe("video analysis: queue", () => {
  let calls: string[];
  let restore: () => void;
  const message = { body: "doc-1", receiptHandle: "rh", messageId: "m" };
  const urls = { queue: "https://sqs/q", dlq: "https://sqs/dlq" };

  beforeEach(() => {
    calls = [];
    restore = stashAll([[sqs, ["deleteMessage", "sendMessage", "changeMessageVisibility"]]]);
    (sqs as any).deleteMessage = async (url: string) => void calls.push(`delete ${url}`);
    (sqs as any).sendMessage = async (url: string, body: string, delay?: number) => void calls.push(`send ${url} ${body}${delay ? ` +${delay}` : ""}`);
    (sqs as any).changeMessageVisibility = async (_url: string, _rh: string, s: number) => void calls.push(`hide ${s}`);
  });
  afterEach(() => restore());

  it("deletes the message when the job is done, held or gone", async () => {
    for (const kind of ["done", "gone"] as const) await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind }, urls);
    await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind: "held", reason: "BIG_VIDEO" }, urls);
    expect(calls).to.deep.equal(["delete https://sqs/q", "delete https://sqs/q", "delete https://sqs/q"]);
  });

  it("drops a duplicate message whose job another run holds, rather than receive it again and again", async () => {
    await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind: "busy" }, urls);
    expect(calls).to.deep.equal(["delete https://sqs/q"]);
  });

  it("waits out a retry delay longer than 15 minutes by hiding the message", async () => {
    await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind: "retry", inSeconds: 7200 }, urls);
    expect(calls).to.deep.equal(["hide 7200"]);
  });

  it("moves to a fresh message when the wait would pass SQS's 12-hour ceiling", async () => {
    const elevenHoursAgo = Date.now() - 11 * 3600_000;
    await VideoAnalysisQueue.settle(message, "doc-1", elevenHoursAgo, { kind: "retry", inSeconds: 7200 }, urls);
    expect(calls).to.deep.equal(["send https://sqs/q doc-1 +900", "delete https://sqs/q"]);
  });

  it("hands a long run to a fresh message", async () => {
    await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind: "handoff" }, urls);
    expect(calls).to.deep.equal(["send https://sqs/q doc-1", "delete https://sqs/q"]);
  });

  it("moves a dead-lettered job's message to the dead-letter queue", async () => {
    await VideoAnalysisQueue.settle(message, "doc-1", Date.now(), { kind: "dead_letter", reason: "corrupt" }, urls);
    expect(calls).to.deep.equal(["send https://sqs/dlq doc-1", "delete https://sqs/q"]);
  });

  it("counts the 12 hours from SQS's first receipt", () => {
    const now = Date.now();
    expect(visibilityLeftS(now, now)).to.equal(12 * 3600 - 60);
    expect(visibilityLeftS(now - 12 * 3600_000, now)).to.equal(0);
  });
});

describe("video analysis: the worker", () => {
  let restore: () => void;
  let job: any;
  let segments: any[];
  let doc: any;
  let segmentCalls: number[];
  let segmentAnswer: (index: number) => cwVideo.VideoCallResult<string>;
  let finalAnswer: cwVideo.VideoCallResult<string>;
  let prefixWrites: number;
  let enqueued: string[];
  let userSpent: number;
  let tenantSpent: number;
  let segmentRequests: any[];
  let scopeCalls: string[][];
  let lockKeys: string[];
  let inFlightUser: number;
  let cuts: any[];
  let cutAnswer: (cut: any, n: number) => Promise<{ frames: number; bytes: number; ms: number }>;

  const ok = (value: string): cwVideo.VideoCallResult<string> => ({ status: "ok", value, retryAfterS: null, error: null, totals: { tokensIn: 10, tokensOut: 1, costUsd: 0.01 } });
  const later: cwVideo.VideoCallResult<string> = { status: "retry_later", value: null, retryAfterS: null, error: "429", totals: { tokensIn: 0, tokensOut: 0, costUsd: 0 } };

  beforeEach(() => {
    restore = stashAll([
      [VideoAnalysisRepo, ["findByDocument", "findDocument", "acquireLease", "renewLease", "releaseLease", "update", "addTotals", "listSegments", "createSegments", "finishSegment", "findById", "upsertForDocument", "findCaseForContext", "userVideoSpendSince", "tenantVideoSpendSince", "updateSegment", "resetFailedCuts", "startIfAllowed", "inFlightVideoUsd"]],
      [cwVideo, ["analyzeVideoSegment", "finalVideoAnalysis"]],
      [s3, ["getPresignedGetUrl", "downloadObjectToTempFile"]],
      [videoSplit, ["probeS3Video"]],
      [MediaLambda as any, ["cutSegment"]],
      [ConsentSvc, ["mayRunAi"]],
      [TenantSettingSvc, ["isBigVideosAllowed"]],
      [DocumentChunkRepo, ["findTextFrom"]],
      [VideoAnalysisSvc as any, ["appendSegmentChunks", "writePrefix", "mediaLambdaConfigured"]],
      [sqs, ["sendMessage"]],
      [callbackScope, ["registerTurnDocuments"]],
    ]);
    scopeCalls = [];
    (callbackScope as any).registerTurnDocuments = async (ids: string[]) => void scopeCalls.push(ids);
    job = {
      id: "job-1", documentId: "doc-1", status: "PENDING", holdReason: null, attempts: 0, nextAttemptAt: null, durationSec: 600,
      estimatedCostUsd: 4, segmentCount: 3, segmentsDone: 1, prefixChunkCount: 0, analysisText: null, costUsd: 0, hasAudio: true, videoHeight: 480,
    };
    segments = [
      { id: "s0", segmentIndex: 0, startSec: 0, endSec: 240, s3Key: "video-segments/doc-1/0.mp4", timeline: "already done", cutReady: true, cutAttempts: 1 },
      { id: "s1", segmentIndex: 1, startSec: 235, endSec: 475, s3Key: "video-segments/doc-1/1.mp4", timeline: null, cutReady: true, cutAttempts: 1 },
      { id: "s2", segmentIndex: 2, startSec: 470, endSec: 600, s3Key: "video-segments/doc-1/2.mp4", timeline: null, cutReady: true, cutAttempts: 1 },
    ];
    doc = {
      id: "doc-1", name: "cctv.mp4", userId: "user-1", organizationId: "org-1", caseId: "case-1", consultationId: null, mimeType: "video/mp4",
      fileSize: 1, ragStatus: "READY", file: { s3Key: "docs/cctv.mp4" },
      organization: { tenantId: "t-ph", videoMonthlyCapUsd: null, tenant: { code: "PH" } }, user: { tenantId: "t-ph", tenant: { code: "PH" } },
    };
    segmentCalls = [];
    segmentAnswer = (i) => ok(`timeline ${i}`);
    finalAnswer = ok("The final analysis.");
    prefixWrites = 0;
    enqueued = [];
    userSpent = 0;
    tenantSpent = 0;
    inFlightUser = 0;
    lockKeys = [];
    segmentRequests = [];

    Object.assign(VideoAnalysisRepo as any, {
      findByDocument: async () => ({ ...job }),
      findDocument: async () => doc,
      acquireLease: async () => true,
      renewLease: async () => {},
      releaseLease: async () => {},
      update: async (_id: string, data: any) => {
        for (const [k, v] of Object.entries(data)) job[k] = v && typeof v === "object" && "increment" in (v as any) ? job[k] + (v as any).increment : v;
        return { ...job };
      },
      addTotals: async () => {},
      listSegments: async () => segments.map((s) => ({ ...s })),
      finishSegment: async (_j: string, segId: string, timeline: string, made: any = {}) => {
        Object.assign(segments.find((s) => s.id === segId), { timeline, ...made });
        job.segmentsDone += 1;
        return { ...job };
      },
      findById: async () => ({ ...job }),
      upsertForDocument: async (id: string) => void enqueued.push(`upsert ${id}`),
      findCaseForContext: async () => null,
      createSegments: async (_j: string, rows: any[]) => {
        segments = rows.map((r, i) => ({ id: `n${i}`, timeline: null, cutReady: false, cutAttempts: 0, ...r }));
        job.segmentCount = rows.length;
        job.segmentsDone = 0;
      },
      updateSegment: async (id: string, data: any) => {
        const seg = segments.find((x) => x.id === id);
        Object.assign(seg, data);
        return { ...seg };
      },
      userVideoSpendSince: async () => userSpent,
      tenantVideoSpendSince: async () => tenantSpent,
      resetFailedCuts: async () => {
        for (const seg of segments) if (!seg.cutReady && !seg.timeline) Object.assign(seg, { cutAttempts: 0 });
      },
      startIfAllowed: async (_id: string, keys: string[], check: () => Promise<string | null>) => {
        lockKeys = keys;
        const hold = await check();
        if (hold) return { hold, job: null };
        Object.assign(job, { status: "RUNNING", holdReason: null, nextAttemptAt: null });
        return { hold: null, job: { ...job } };
      },
      inFlightVideoUsd: async () => ({ user: inFlightUser, tenant: 0, organization: 0 }),
    });
    Object.assign(cwVideo as any, {
      analyzeVideoSegment: async (req: { index: number }) => {
        segmentCalls.push(req.index);
        segmentRequests.push(req);
        // chat-wonder's answer for a part: its timeline, and who made it.
        const answer = segmentAnswer(req.index);
        return {
          ...answer,
          value: typeof answer.value === "string" ? { timeline: answer.value, provider: "openai", hasSoundNotes: null, soundNotes: null } : answer.value,
        };
      },
      finalVideoAnalysis: async () => finalAnswer,
    });
    (s3 as any).getPresignedGetUrl = async (k: string) => `https://signed/${k}`;
    (ConsentSvc as any).mayRunAi = async () => true;
    (TenantSettingSvc as any).isBigVideosAllowed = async () => false;
    (DocumentChunkRepo as any).findTextFrom = async () => "transcript";
    Object.assign(VideoAnalysisSvc as any, {
      appendSegmentChunks: async () => {},
      writePrefix: async () => {
        prefixWrites += 1;
        return true;
      },
      mediaLambdaConfigured: () => true,
    });
    cuts = [];
    cutAnswer = async () => ({ frames: 3, bytes: 1, ms: 1 });
    (MediaLambda as any).cutSegment = async (cut: any) => {
      cuts.push(cut);
      return cutAnswer(cut, cuts.length);
    };
    // The worker never downloads a video: the ffmpeg function cuts it, S3 to S3.
    (s3 as any).downloadObjectToTempFile = async () => {
      throw new Error("the worker must never download a video");
    };
    (videoSplit as any).probeS3Video = async () => ({ durationSec: 500, hasVideo: true, hasAudio: true, videoHeight: 1080, sizeBytes: 1, etag: "etag-1" });
    (sqs as any).sendMessage = async (_url: string, body: string) => void enqueued.push(`send ${body}`);
  });
  afterEach(() => restore());

  const ctx = { shouldHandOff: () => false };

  it("resumes from the first unfinished segment, then writes the final analysis on top and finishes", async () => {
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "done" });
    expect(segmentCalls.sort()).to.deep.equal([1, 2]);
    expect(job.status).to.equal("DONE");
    expect(job.analysisText).to.equal("The final analysis.");
    expect(prefixWrites).to.equal(1);
  });

  it("re-queues with a growing delay on retry_later, and keeps the finished segments", async () => {
    segmentAnswer = (i) => (i === 2 ? later : ok(`timeline ${i}`));
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "retry", inSeconds: 60 });
    expect(job.status).to.equal("RETRY_WAIT");
    expect(job.attempts).to.equal(1);
    expect(segments[1].timeline).to.equal("timeline 1");

    job.nextAttemptAt = null;
    const second = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(second).to.deep.equal({ kind: "retry", inSeconds: 300 });
  });

  it("goes to the dead-letter queue after the last attempt", async () => {
    segmentAnswer = () => later;
    job.attempts = VIDEO_MAX_ATTEMPTS - 1;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("dead_letter");
    expect(job.status).to.equal("DEAD_LETTER");
  });

  it("sends a permanent failure straight to the dead-letter queue, with no paid retries", async () => {
    segmentAnswer = () => ({ ...later, status: "permanent_failure", error: "codec" });
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("dead_letter");
    expect(job.attempts).to.equal(0);
  });

  it("waits out RETRY_WAIT without running", async () => {
    job.status = "RETRY_WAIT";
    job.nextAttemptAt = new Date(Date.now() + 90_000);
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("retry");
    expect(segmentCalls).to.deep.equal([]);
  });

  it("holds a big video while its tenant doesn't allow big videos", async () => {
    job.estimatedCostUsd = 100;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "BIG_VIDEO" });
    expect(job.status).to.equal("PENDING");
    expect(segmentCalls).to.deep.equal([]);
  });

  it("runs a big video once its tenant allows them", async () => {
    job.estimatedCostUsd = 100;
    (TenantSettingSvc as any).isBigVideosAllowed = async () => true;
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
  });

  it("leaves the organization monthly cap off while its flag is off", async () => {
    doc.organization.videoMonthlyCapUsd = 0.01;
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
  });

  it("holds the job while the owner hasn't consented to AI processing", async () => {
    (ConsentSvc as any).mayRunAi = async () => false;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "CONSENT" });
  });

  it("holds a video that would take its owner past the user monthly limit", async () => {
    userSpent = 48;
    job.segmentsDone = 0;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "USER_MONTHLY_LIMIT" });
    expect(job.status).to.equal("PENDING");
    expect(segmentCalls).to.deep.equal([]);
  });

  it("counts what the owner's other running videos are still to cost, checked under one lock per owner", async () => {
    // $4 estimate, about $2.67 left: $40 spent and $8 still running elsewhere puts it past $50.
    userSpent = 40;
    inFlightUser = 8;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "USER_MONTHLY_LIMIT" });
    expect(lockKeys).to.include.members(["video-limit:user:user-1", "video-limit:tenant:t-ph", "video-limit:org:org-1"]);
  });

  it("counts only the unfinished parts of a resumed video against the limit", async () => {
    // $4 estimate, 1 of 3 parts done: about $2.67 left, so $47 + $2.67 stays under $50.
    userSpent = 47;
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
  });

  it("holds a video that would take its tenant past the tenant monthly limit", async () => {
    tenantSpent = 499;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "TENANT_MONTHLY_LIMIT" });
  });

  it("lifts the user and tenant monthly limits where the tenant allows big videos", async () => {
    userSpent = 1_000;
    tenantSpent = 10_000;
    (TenantSettingSvc as any).isBigVideosAllowed = async () => true;
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
  });

  it("stops sending parts to the model once consent is withdrawn mid-run", async () => {
    let checks = 0;
    // Allowed at the start and for the first unfinished part, then withdrawn.
    (ConsentSvc as any).mayRunAi = async () => ++checks <= 2;
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "held", reason: "CONSENT" });
    expect(segmentCalls).to.deep.equal([1]);
    expect(job.holdReason).to.equal("CONSENT");
  });

  it("sends chat-wonder an idempotency key per job and part", async () => {
    await VideoAnalysisSvc.run("doc-1", ctx);
    expect(segmentRequests.map((r) => r.idempotencyKey).sort()).to.deep.equal(["job-1:1", "job-1:2"]);
  });

  it("reads a new video's length from S3 and has the ffmpeg function cut its parts, never downloading it", async () => {
    Object.assign(job, { durationSec: null, estimatedCostUsd: null, segmentCount: 0, segmentsDone: 0 });
    segments = [];
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "done" });
    expect(job).to.include({ durationSec: 500, hasAudio: true, videoHeight: 1080, sourceEtag: "etag-1", segmentCount: 3 });
    expect(segments.map((x) => [x.startSec, x.endSec, x.s3Key])).to.deep.equal([
      [0, 240, "video-segments/doc-1/0.mp4"],
      [235, 475, "video-segments/doc-1/1.mp4"],
      [470, 500, "video-segments/doc-1/2.mp4"],
    ]);
    const byStart = [...cuts].sort((x, y) => x.startSec - y.startSec);
    // The last part runs to the end of the video.
    expect(byStart.map((c) => [c.startSec, c.durationSec])).to.deep.equal([[0, 240], [235, 240], [470, null]]);
    // The function reads the original through a presigned link and writes the part's files itself.
    expect(byStart[0]).to.deep.equal({ inputUrl: "https://signed/docs/cctv.mp4", startSec: 0, durationSec: 240, hasAudio: true, fps: 2, keys: segmentKeys("doc-1", 0) });
    expect(segmentCalls.sort()).to.deep.equal([0, 1, 2]);
  });

  it("tells chat-wonder which part to fetch frames for, never a video or S3 access", async () => {
    segments[1].frameCount = 3;
    await VideoAnalysisSvc.run("doc-1", ctx);
    const media = segmentRequests.find((r) => r.index === 1).media;
    expect(media).to.deep.equal({ caseDocumentId: "doc-1", segmentIndex: 1, startSec: 235, endSec: 475, frameCount: 3, fps: 2, hasAudio: true, timedTranscript: "", soundNotes: null });
    expect(segmentRequests[0]).not.to.have.property("segmentUrl");
    // chat-wonder fetches the frames back through the media route, which answers only for
    // documents handed to it: the run hands this one over first.
    expect(scopeCalls).to.deep.include(["doc-1"]);
  });

  it("keeps the number of frames the function saved for a part it cut", async () => {
    segments[2].cutReady = false;
    cutAnswer = async () => ({ frames: 7, bytes: 1, ms: 1 });
    await VideoAnalysisSvc.run("doc-1", ctx);
    expect(segments[2]).to.include({ cutReady: true, frameCount: 7, frameFirstIndex: 0, cutAttempts: 2 });
  });

  it("cuts a part again when the function saved no frames", async () => {
    segments[2].cutReady = false;
    cutAnswer = async (_cut, n) => ({ frames: n === 1 ? 0 : 3, bytes: 1, ms: 1 });
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
    expect(cuts).to.have.length(2);
  });

  it("analyzes a part only once its cut is back", async () => {
    segments[2].cutReady = false;
    const events: string[] = [];
    cutAnswer = async () => {
      await new Promise((r) => setTimeout(r, 20));
      events.push("cut 2");
      return { frames: 3, bytes: 1, ms: 1 };
    };
    const analyze = (cwVideo as any).analyzeVideoSegment;
    (cwVideo as any).analyzeVideoSegment = async (req: any) => {
      events.push(`analyze ${req.index}`);
      return analyze(req);
    };
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
    // Part 2 was already cut and didn't wait; part 3 waited for its cut.
    expect(events).to.deep.equal(["analyze 1", "cut 2", "analyze 2"]);
  });

  it("cuts a part again when the function fails on it, and gives up on the video after three tries", async () => {
    segments[2] = { ...segments[2], cutReady: false };
    cutAnswer = async () => {
      throw new MediaLambdaFunctionError("ffmpeg exited with code 1");
    };
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("dead_letter");
    // One try was spent before (cutAttempts 1): two more, then it stops.
    expect(cuts).to.have.length(2);
    expect(job.lastError).to.match(/could not cut segment 3 after 3 tries: ffmpeg exited with code 1/);
    expect(job.attempts).to.equal(0);
  });

  it("tries the whole job again later when the function can't be reached", async () => {
    segments[2].cutReady = false;
    cutAnswer = async () => {
      throw new Error("socket hang up");
    };
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome).to.deep.equal({ kind: "retry", inSeconds: 60 });
    expect(job.attempts).to.equal(1);
    // Not the part's fault: its tries are untouched.
    expect(segments[2].cutAttempts).to.equal(1);
  });

  it("finishes a video with no picture from its transcript alone, without cutting it", async () => {
    Object.assign(job, { durationSec: null, segmentCount: 0, segmentsDone: 0 });
    (videoSplit as any).probeS3Video = async () => ({ durationSec: 60, hasVideo: false, hasAudio: true, videoHeight: null, sizeBytes: 1, etag: null });
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
    expect(cuts).to.deep.equal([]);
    expect(segmentCalls).to.deep.equal([]);
  });

  it("dead-letters a file whose header can't be read, without retrying", async () => {
    Object.assign(job, { durationSec: null, segmentCount: 0, segmentsDone: 0 });
    (videoSplit as any).probeS3Video = async () => {
      throw new videoSplit.UnreadableVideoError("The video has no readable length");
    };
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("dead_letter");
    expect(job.attempts).to.equal(0);
  });

  it("never analyzes a KR video, and sets its job aside so the sweep stops sending it", async () => {
    doc.organization.tenant.code = "KR";
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("gone");
    expect(segmentCalls).to.deep.equal([]);
    expect(job.holdReason).to.equal("NOT_ANALYZABLE");
  });

  it("sets aside a video whose transcript failed, until extraction queues it again", async () => {
    doc.ragStatus = "FAILED";
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("gone");
    expect(job).to.include({ holdReason: "NOT_ANALYZABLE", lastError: "The video's transcript failed" });
  });

  it("gives each run its own lease, so two copies of a message in one process can't both run", async () => {
    const owners: string[] = [];
    (VideoAnalysisRepo as any).acquireLease = async (_id: string, owner: string) => {
      owners.push(owner);
      return owners.length === 1;
    };
    const [a, b] = await Promise.all([VideoAnalysisSvc.run("doc-1", ctx), VideoAnalysisSvc.run("doc-1", ctx)]);
    expect(owners[0]).not.to.equal(owners[1]);
    expect([a.kind, b.kind]).to.include("busy");
  });

  it("waits for every part being analyzed before giving up the run when one part throws", async () => {
    let finished = 0;
    Object.assign(cwVideo as any, {
      analyzeVideoSegment: async (req: { index: number }) => {
        segmentCalls.push(req.index);
        await new Promise((r) => setTimeout(r, req.index === 2 ? 30 : 1));
        finished += 1;
        return { ...ok(""), value: { timeline: `timeline ${req.index}`, provider: "openai", hasSoundNotes: null, soundNotes: null } };
      },
    });
    (VideoAnalysisSvc as any).appendSegmentChunks = async (_j: string, _d: string, text: string) => {
      if (text.includes("timeline 1")) throw new Error("429 from embeddings");
    };
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("retry");
    // Part 3 was still being analyzed when part 2 threw: the run waited for it.
    expect(finished).to.equal(2);
    expect(segments[2].timeline).to.equal("timeline 2");
  });

  it("never restarts a dead-lettered job on a stray message: only a re-drive does", async () => {
    job.status = "DEAD_LETTER";
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("gone");
    expect(segmentCalls).to.deep.equal([]);
    expect(job.status).to.equal("DEAD_LETTER");
  });

  it("keeps a final analysis that couldn't be written yet, and writes it later without paying again", async () => {
    let finals = 0;
    (cwVideo as any).finalVideoAnalysis = async () => {
      finals += 1;
      return finalAnswer;
    };
    let writes = 0;
    (VideoAnalysisSvc as any).writePrefix = async () => ++writes > 1;
    // The transcript was being indexed again when the analysis came back: not DONE yet.
    expect(await VideoAnalysisSvc.run("doc-1", ctx)).to.deep.equal({ kind: "retry", inSeconds: 60 });
    expect(job.status).to.not.equal("DONE");
    expect(job.analysisText).to.equal("The final analysis.");
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
    expect(job.status).to.equal("DONE");
    expect(finals).to.equal(1);
  });

  it("gives a re-driven job's failed cuts a fresh round of tries", async () => {
    segments[2] = { ...segments[2], cutReady: false, cutAttempts: 3 };
    job.status = "DEAD_LETTER";
    await VideoAnalysisSvc.redrive("job-1");
    const outcome = await VideoAnalysisSvc.run("doc-1", ctx);
    expect(outcome.kind).to.equal("done");
    expect(cuts).to.have.length(1);
    expect(segments[2]).to.include({ cutReady: true, cutAttempts: 1 });
  });

  it("doesn't write the final analysis from a transcript that is being rewritten", async () => {
    let reads = 0;
    (VideoAnalysisRepo as any).findDocument = async () => (reads++ === 0 ? doc : { ...doc, ragStatus: "PENDING" });
    expect(await VideoAnalysisSvc.run("doc-1", ctx)).to.deep.equal({ kind: "retry", inSeconds: 60 });
    expect(prefixWrites).to.equal(0);
  });

  it("waits for the transcript while the document is still indexing (not counted as an attempt)", async () => {
    doc.ragStatus = "PENDING";
    expect(await VideoAnalysisSvc.run("doc-1", ctx)).to.deep.equal({ kind: "retry", inSeconds: 60 });
    expect(job.attempts).to.equal(0);
  });

  it("steps aside when another worker holds the job", async () => {
    (VideoAnalysisRepo as any).acquireLease = async () => false;
    expect(await VideoAnalysisSvc.run("doc-1", ctx)).to.deep.equal({ kind: "busy" });
  });

  it("hands off to a fresh message before SQS's 12-hour ceiling", async () => {
    const outcome = await VideoAnalysisSvc.run("doc-1", { shouldHandOff: () => true });
    expect(outcome).to.deep.equal({ kind: "handoff" });
    expect(job.status).to.equal("RUNNING");
  });

  it("puts a DONE job's analysis back after its transcript is indexed again, without new calls", async () => {
    Object.assign(job, { status: "DONE", analysisText: "kept", prefixChunkCount: 0 });
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("done");
    expect(prefixWrites).to.equal(1);
    expect(segmentCalls).to.deep.equal([]);
  });

  it("keeps a part made on the Bedrock backup with its sound notes, and sends each part its lines of the timed transcript", async () => {
    job.timedTranscript = "[00:03:50] Speaker 0: Too early.\n[00:03:53] Speaker 0: Hello.\n[00:05:00] Speaker 1: My SSS is 12-3456789-0.\n[00:08:30] Speaker 0: Later.";
    segmentAnswer = (i) => ok(`timeline ${i}`);
    Object.assign(cwVideo as any, {
      analyzeVideoSegment: async (req: any) => {
        segmentRequests.push(req);
        return { ...ok(""), value: { timeline: `backup ${req.index}`, provider: "bedrock", hasSoundNotes: true, soundNotes: "[00:04:25] (sound) A bang" } };
      },
    });
    let finalMedia: any[] = [];
    (cwVideo as any).finalVideoAnalysis = async (req: any) => {
      finalMedia = req.media;
      return finalAnswer;
    };
    await VideoAnalysisSvc.run("doc-1", ctx);
    expect(segments[1]).to.include({ timeline: "backup 1", provider: "bedrock", hasSoundNotes: true, soundNotes: "[00:04:25] (sound) A bang" });
    const part1 = segmentRequests.find((r) => r.index === 1).media;
    expect(part1.timedTranscript).to.match(/^\[00:03:53\] Speaker 0: Hello\.\n\[00:05:00\] Speaker 1: My SSS is /);
    // A PH ID number is masked before it reaches the model, as everywhere else.
    expect(part1.timedTranscript).not.to.contain("12-3456789-0");
    // The second look at a key moment gets the stored sound notes.
    expect(finalMedia[1].soundNotes).to.equal("[00:04:25] (sound) A bang");
  });

  it("queues a video once it's indexed, but never a KR one or an audio file", async () => {
    await VideoAnalysisSvc.enqueueForDocument({ id: "v", mimeType: "video/mp4", name: "a.mp4" }, "PH", "https://sqs/q");
    (VideoAnalysisSvc as any).mediaLambdaConfigured = () => false;
    await VideoAnalysisSvc.enqueueForDocument({ id: "no-fn", mimeType: "video/mp4", name: "a.mp4" }, "PH", "https://sqs/q");
    (VideoAnalysisSvc as any).mediaLambdaConfigured = () => true;
    await VideoAnalysisSvc.enqueueForDocument({ id: "kr", mimeType: "video/mp4", name: "a.mp4" }, "KR", "https://sqs/q");
    await VideoAnalysisSvc.enqueueForDocument({ id: "a", mimeType: "audio/mpeg", name: "a.mp3" }, "PH", "https://sqs/q");
    expect(enqueued).to.deep.equal(["upsert v", "send v"]);
  });

  it("keeps a video's timed transcript on its job when it's queued", async () => {
    const kept: any[] = [];
    (VideoAnalysisRepo as any).upsertForDocument = async (id: string, timed: unknown) => void kept.push([id, timed]);
    await VideoAnalysisSvc.enqueueForDocument({ id: "v", mimeType: "video/mp4", name: "a.mp4" }, "PH", "https://sqs/q", "[00:00:01] Hi.");
    await VideoAnalysisSvc.enqueueForDocument({ id: "w", mimeType: "video/mp4", name: "a.mp4" }, "PH", "https://sqs/q");
    expect(kept).to.deep.equal([["v", "[00:00:01] Hi."], ["w", undefined]]);
  });
});

describe("video analysis: settings and housekeeping", () => {
  it("takes the Allow big videos switch on its own, as a real boolean", () => {
    expect(updateTenantSettingsSchema.validate({ allowBigVideos: true }).error).to.equal(undefined);
    expect(updateTenantSettingsSchema.validate({ allowBigVideos: "true" }).error).to.not.equal(undefined);
  });

  it("lets an admin approve gpt-6.3-astra but doesn't turn it on for chat by default", () => {
    expect(OPENAI_MODELS).to.not.include("gpt-6.3-astra");
    const input = { clients: ["gpt-5.6-luna"], lawyers: ["gpt-5.6-luna", "gpt-6.3-astra"] };
    expect(validatePolicy("UK", input).lawyers).to.include("gpt-6.3-astra");
  });

  it("removes transcription audio copies left over a day, whatever the purge flag", async () => {
    const now = new Date("2026-12-23T00:00:00Z");
    const removed: string[] = [];
    const count = await purgeLeftoverTranscribeAudio(
      async (key: string) => void removed.push(key),
      async () => [
        { key: "transcribe-audio/a-1.ogg", lastModified: new Date("2026-12-21T00:00:00Z") },
        { key: "transcribe-audio/b-1.ogg", lastModified: new Date("2026-12-22T23:00:00Z") },
      ],
      now,
    );
    expect(count).to.equal(1);
    expect(removed).to.deep.equal(["transcribe-audio/a-1.ogg"]);
  });

  it("removes the segment files of deleted documents only", async () => {
    const restore = stashAll([[prisma.document, ["findMany"]]]);
    (prisma.document as any).findMany = async () => [{ id: "live" }];
    const removed: string[] = [];
    const listed: string[] = [];
    try {
      const count = await purgeOrphanVideoSegments(
        async (prefix: string) => {
          removed.push(prefix);
          return 485;
        },
        async (prefix: string) => {
          listed.push(prefix);
          return ["video-segments/live/", "video-segments/gone/"];
        },
      );
      expect(count).to.equal(485);
    } finally {
      restore();
    }
    // One folder per document is listed, never every file, and a gone document's folder goes whole.
    expect(listed).to.deep.equal(["video-segments/"]);
    expect(removed).to.deep.equal(["video-segments/gone/"]);
  });
});

describe("video analysis: holds, limits and status", () => {
  let restore: () => void;
  let sent: string[];
  let cleared: string[][];

  beforeEach(() => {
    restore = stashAll([
      [VideoAnalysisRepo, ["findHeldForUser", "findMonthlyHeldBefore", "clearHold", "findByDocument"]],
      [sqs, ["sendMessage"]],
      [ConsentSvc, ["mayRunAi"]],
      [ConsentRepo, ["findPendingDocumentIds"]],
      [VideoAnalysisSvc, ["releaseHeldForUser"]],
    ]);
    sent = [];
    cleared = [];
    (sqs as any).sendMessage = async (_url: string, body: string) => void sent.push(body);
    (VideoAnalysisRepo as any).clearHold = async (ids: string[]) => void cleared.push(ids);
  });
  afterEach(() => restore());

  it("has no monthly limit at 0, and holds past a limit otherwise", () => {
    expect(overMonthlyLimit(1_000, 10, 0)).to.equal(false);
    expect(overMonthlyLimit(45, 5, 50)).to.equal(false);
    expect(overMonthlyLimit(45, 5.01, 50)).to.equal(true);
  });

  it("re-queues a user's consent-held videos once they consent again", async () => {
    let askedReason = "";
    (VideoAnalysisRepo as any).findHeldForUser = async (_u: string, reason: string) => {
      askedReason = reason;
      return [{ id: "j1", documentId: "d1" }, { id: "j2", documentId: "d2" }];
    };
    const count = await VideoAnalysisSvc.releaseHeldForUser("user-1", "https://queue");
    expect(count).to.equal(2);
    expect(askedReason).to.equal("CONSENT");
    expect(cleared).to.deep.equal([["j1", "j2"]]);
    expect(sent).to.deep.equal(["d1", "d2"]);
  });

  it("releases consent-held videos from ConsentSvc when AI consent is granted", async () => {
    (ConsentSvc as any).mayRunAi = async () => true;
    (ConsentRepo as any).findPendingDocumentIds = async () => [];
    const released: string[] = [];
    (VideoAnalysisSvc as any).releaseHeldForUser = async (userId: string) => {
      released.push(userId);
      return 0;
    };
    await (ConsentSvc as any).releaseHeldDocuments("user-1");
    expect(released).to.deep.equal(["user-1"]);
  });

  it("re-queues jobs a monthly limit held last month, once the new month starts", async () => {
    let asked: { reasons: string[]; before: Date } | null = null;
    (VideoAnalysisRepo as any).findMonthlyHeldBefore = async (reasons: string[], before: Date) => {
      asked = { reasons, before };
      return [{ id: "j3", documentId: "d3" }];
    };
    const count = await VideoAnalysisSvc.releaseMonthlyHolds(new Date("2027-01-03T10:00:00Z"), "https://queue");
    expect(count).to.equal(1);
    expect(asked!.reasons).to.have.members(["USER_MONTHLY_LIMIT", "TENANT_MONTHLY_LIMIT", "ORG_MONTHLY_CAP"]);
    expect(asked!.before.toISOString()).to.equal("2027-01-01T00:00:00.000Z");
    expect(sent).to.deep.equal(["d3"]);
  });

  it("gives the apps a video's analysis status", async () => {
    (VideoAnalysisRepo as any).findByDocument = async () => ({
      status: "PENDING", holdReason: "USER_MONTHLY_LIMIT", segmentsDone: 2, segmentCount: 5, nextAttemptAt: null, analysisText: null, finishedAt: null,
    });
    expect(await VideoAnalysisSvc.statusForDocument("d1")).to.deep.include({
      documentId: "d1", status: "PENDING", holdReason: "USER_MONTHLY_LIMIT", segmentsDone: 2, segmentCount: 5, analysisReady: false, failed: false,
    });
    (VideoAnalysisRepo as any).findByDocument = async () => null;
    expect(await VideoAnalysisSvc.statusForDocument("d2")).to.deep.equal({ documentId: "d2", status: null });
  });

  it("locks the job row before clearing its analysis count when the transcript is re-indexed", async () => {
    const calls: string[] = [];
    const tx = {
      $queryRaw: async (strings: TemplateStringsArray) => void calls.push(strings.join("?").includes("FOR UPDATE") ? "lock" : "query"),
      videoAnalysisJob: { updateMany: async (args: any) => void calls.push(`reset ${args.data.prefixChunkCount}`) },
    };
    await VideoAnalysisRepo.resetPrefix("d1", tx as any);
    expect(calls).to.deep.equal(["lock", "reset 0"]);
  });
});

describe("video analysis: file checks", () => {
  it("takes an old QuickTime file by its first atom only when the atom's size is sane", () => {
    const atom = (size: number, type: string) => {
      const head = Buffer.alloc(16);
      head.writeUInt32BE(size, 0);
      head.write(type, 4, "ascii");
      return head;
    };
    expect(contentMatchesExtension("clip.mov", atom(8, "free"))).to.equal(true);
    expect(contentMatchesExtension("clip.mov", atom(1, "mdat"))).to.equal(true);
    expect(contentMatchesExtension("clip.mov", atom(0, "free"))).to.equal(false);
    expect(contentMatchesExtension("clip.mov", atom(4, "wide"))).to.equal(false);
    expect(contentMatchesExtension("clip.mov", atom(16, "abcd"))).to.equal(false);
  });
});

describe("video analysis: mov, avi and mkv audio for transcription", () => {
  let restore: () => void;
  let calls: string[];

  beforeEach(() => {
    restore = stashAll([
      [MediaLambda as any, ["configured", "extractAudio"]],
      [videoSplit, ["probeS3Video"]],
      [transcription, ["transcribeS3Media"]],
      [s3, ["deleteFromS3", "getPresignedGetUrl", "downloadObjectToTempFile"]],
    ]);
    calls = [];
    Object.assign(MediaLambda as any, {
      configured: () => true,
      extractAudio: async (inputUrl: string, key: string) => {
        calls.push(`extract ${inputUrl} ${key}`);
        return { bytes: 1, ms: 1 };
      },
    });
    (videoSplit as any).probeS3Video = async () => ({ durationSec: 30, hasVideo: true, hasAudio: true, videoHeight: 480, sizeBytes: 1, etag: "e" });
    (transcription as any).transcribeS3Media = async (key: string) => {
      calls.push(`transcribe ${key}`);
      return " hello there ";
    };
    Object.assign(s3 as any, {
      getPresignedGetUrl: async (k: string) => `https://signed/${k}`,
      deleteFromS3: async (k: string) => void calls.push(`delete ${k}`),
      downloadObjectToTempFile: async () => {
        throw new Error("never downloaded");
      },
    });
  });
  afterEach(() => restore());

  it("has the ffmpeg function pull the sound out S3 to S3, transcribes it, then removes it", async () => {
    const text = await transcribeExtractedAudio("docs/clip.mov", "doc-9", "clip.mov");
    expect(text).to.equal("hello there");
    expect(calls[0]).to.match(/^extract https:\/\/signed\/docs\/clip\.mov transcribe-audio\/doc-9-[0-9a-f]{16}\.ogg$/);
    expect(calls[1]).to.match(/^transcribe transcribe-audio\/doc-9-[0-9a-f]{16}\.ogg$/);
    // Named from the file, not the time: a retry writes (and reads) the same key.
    const first = calls[1];
    calls.length = 0;
    await transcribeExtractedAudio("docs/clip.mov", "doc-9", "clip.mov");
    expect(calls[1]).to.equal(first);
    expect(calls[2]).to.equal(calls[1].replace("transcribe ", "delete "));
  });

  it("keeps request tokens short and the same for the same request", () => {
    const long = `${"9b2f6c1e-1111-2222-3333-444455556666"}:audio:${"\"" + "a".repeat(32) + "-12\""}`;
    expect(requestTokenFor(long)).to.have.length(40);
    expect(requestTokenFor(long)).to.equal(requestTokenFor(long));
    expect(requestTokenFor(long)).not.to.equal(requestTokenFor(`${long}x`));
  });

  it("indexes a placeholder for a video with no sound, without calling the function", async () => {
    (videoSplit as any).probeS3Video = async () => ({ durationSec: 30, hasVideo: true, hasAudio: false, videoHeight: 480, sizeBytes: 1, etag: "e" });
    expect(await transcribeExtractedAudio("docs/clip.mkv", "doc-9", "clip.mkv")).to.match(/no audio track/);
    expect(calls).to.deep.equal([]);
  });

  it("leaves mp4 to Transcribe directly", async () => {
    expect(await transcribeExtractedAudio("docs/clip.mp4", "doc-9", "clip.mp4")).to.equal(null);
  });

  it("fails as our setup, not as a bad file, when the ffmpeg function isn't set up", async () => {
    (MediaLambda as any).configured = () => false;
    let caught: any;
    try {
      await transcribeExtractedAudio("docs/clip.avi", "doc-9", "clip.avi");
    } catch (err) {
      caught = err;
    }
    expect(failureReasonOf(caught, "read")).to.equal("PROCESSING_FAILED");
  });
});

describe("video analysis: frames and sound for chat-wonder, as presigned links", () => {
  let restore: () => void;
  beforeEach(() => {
    restore = stashAll([[VideoAnalysisRepo, ["findByDocument", "listSegments"]], [s3, ["getPresignedGetUrl"]]]);
    (s3 as any).getPresignedGetUrl = async (key: string, ttl: number) => `https://signed/${key}?ttl=${ttl}`;
    (VideoAnalysisRepo as any).findByDocument = async () => ({ id: "job-1", hasAudio: true });
    (VideoAnalysisRepo as any).listSegments = async () => [
      { segmentIndex: 0, startSec: 0, endSec: 240, frameCount: 480, frameFirstIndex: 1, cutReady: true },
      { segmentIndex: 1, startSec: 235, endSec: 475, frameCount: 0, frameFirstIndex: 0, cutReady: false },
    ];
  });
  afterEach(() => restore());

  it("picks the frames in a range, by their place in the full video", () => {
    const seg = { startSec: 235, endSec: 475, frameCount: 480, frameFirstIndex: 1 };
    expect(framesInRange(seg, 2, 240, 241.5, 600)).to.deep.equal([
      { number: 11, atSec: 240 },
      { number: 12, atSec: 240.5 },
      { number: 13, atSec: 241 },
      { number: 14, atSec: 241.5 },
    ]);
    expect(framesInRange(seg, 2, 0, 10, 600)).to.deep.equal([]);
    // A long range is spread evenly over its frames, never more than the cap.
    const spread = framesInRange(seg, 2, 0, 10_000, 10);
    expect(spread).to.have.length(10);
    expect(spread[0]).to.deep.equal({ number: 1, atSec: 235 });
  });

  it("hands out presigned links to the frames and the sound, never keys or a bucket", async () => {
    const media: any = await VideoAnalysisSvc.mediaForRange("doc-1", 0, 10, 11);
    expect(media.frames).to.deep.equal([
      { atSec: 10, url: "https://signed/video-segments/doc-1/0/frames/frame.0000021.jpg?ttl=1800" },
      { atSec: 10.5, url: "https://signed/video-segments/doc-1/0/frames/frame.0000022.jpg?ttl=1800" },
      { atSec: 11, url: "https://signed/video-segments/doc-1/0/frames/frame.0000023.jpg?ttl=1800" },
    ]);
    expect(media.audioUrl).to.equal("https://signed/video-segments/doc-1/0/audio.mp3?ttl=1800");
    // The small copy with sound, for Pegasus on chat-wonder's Bedrock backup.
    expect(media.smallVideoUrl).to.equal("https://signed/video-segments/doc-1/0/small.mp4?ttl=1800");
    expect(JSON.stringify(media)).not.to.match(/bucket|s3:\/\//);
  });

  it("gives a part the timed transcript's lines from a few seconds before it to its end", () => {
    const timed = "[00:03:50] a\n[00:03:53] b\n[00:07:55] c\n[00:07:56] d\nno time";
    expect(transcriptLinesBetween(timed, 235, 475)).to.equal("[00:03:53] b\n[00:07:55] c");
    expect(transcriptLinesBetween(null, 0, 10)).to.equal("");
  });

  it("says in a part's indexed text when it was made on the Bedrock backup", () => {
    const seg = { segmentIndex: 0, startSec: 0, endSec: 240 };
    expect(segmentPageText(seg, 2, "t")).to.contain("(gpt-6.3-astra);");
    expect(segmentPageText({ ...seg, provider: "bedrock" }, 2, "t")).to.contain("gpt-6.3-astra on the Bedrock backup, from still frames and the transcript");
  });

  it("has nothing for a segment that isn't cut yet", async () => {
    expect(await VideoAnalysisSvc.mediaForRange("doc-1", 1, 240, 250)).to.equal(null);
    expect(await VideoAnalysisSvc.mediaForRange("doc-1", 7, 0, 10)).to.equal(null);
  });
});
