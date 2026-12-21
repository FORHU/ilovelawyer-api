import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import axios from "axios";
import prisma from "../src/lib/prisma";
import * as sqs from "../src/lib/sqs";
import * as s3 from "../src/utils/s3";
import * as videoSplit from "../src/utils/video-split";
import * as cwVideo from "../src/utils/chat-wonder-video";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import LlmUsageSvc from "../src/services/llm-usage.service";
import VideoAnalysisRepo from "../src/repositories/video-analysis.repository";
import VideoAnalysisSvc, {
  estimateVideoCostUsd,
  isBigVideo,
  isVideoDocument,
  prefixPages,
  retryDelaySeconds,
} from "../src/services/video-analysis.service";
import VideoAnalysisQueue, { visibilityLeftS } from "../src/queues/video-analysis.queue";
import ConsentSvc from "../src/services/consent.service";
import TenantSettingSvc from "../src/services/tenant-setting.service";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import { estimateCostUsd } from "../src/constants/llm-pricing.constants";
import { VIDEO_USAGE_FEATURE, VIDEO_MAX_ATTEMPTS } from "../src/constants/video-analysis.constants";
import { updateTenantSettingsSchema } from "../src/validation/admin.validation";
import { validatePolicy, OPENAI_MODELS } from "../src/services/ai-model-policy.service";
import { purgeOrphanVideoSegments } from "../src/queues/file-cleanup.queue";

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
    restore = stashAll([[LlmUsageRepo, ["create"]], [axios, ["post"]]]);
    (LlmUsageRepo as any).create = async (data: object) => {
      rows.push(data);
      return data;
    };
  });
  afterEach(() => restore());

  const usage = (input: number, output: number) => ({ model: "gpt-6.3-astra", prompt_tokens: input, completion_tokens: output });

  it("records a segment call under documentVideoAnalyze, charged to the document's owner", async () => {
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "00:00:05 a car stops", usage: usage(50_000, 2_000) } });
    const result = await cwVideo.analyzeVideoSegment(
      { segmentUrl: "https://signed/seg", index: 0, startSec: 0, endSec: 240, filename: "cctv.mp4" },
      { organizationId: "org-1", caseId: "case-1" },
    );
    await tick();
    expect(result.status).to.equal("ok");
    expect(result.value).to.equal("00:00:05 a car stops");
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({ feature: VIDEO_USAGE_FEATURE, model: "gpt-6.3-astra", chargedToUser: true, organizationId: "org-1", caseId: "case-1", source: "REPORTED" });
    expect(result.totals.tokensIn).to.equal(50_000);
  });

  it("records retries after a bad model output too, but not charged to the user", async () => {
    (axios as any).post = async () => ({
      data: { status: "ok", timeline: "t", usage: usage(50_000, 2_000), uncharged_usage: usage(40_000, 100) },
    });
    const result = await cwVideo.analyzeVideoSegment({ segmentUrl: "u", index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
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
    const result = await cwVideo.analyzeVideoSegment({ segmentUrl: "u", index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
    await tick();
    expect(result.status).to.equal("retry_later");
    expect(result.retryAfterS).to.equal(120);
    expect(rows).to.have.length(1);
    expect(rows[0].success).to.equal(false);
  });

  it("treats an empty timeline as a bad answer to retry, not a result", async () => {
    (axios as any).post = async () => ({ data: { status: "ok", timeline: "  ", usage: usage(1, 1) } });
    const result = await cwVideo.analyzeVideoSegment({ segmentUrl: "u", index: 0, startSec: 0, endSec: 240, filename: "a.mp4" }, {});
    expect(result.status).to.equal("retry_later");
  });

  it("passes chat-wonder's permanent_failure on", async () => {
    (axios as any).post = async () => ({ data: { status: "permanent_failure", error: "no access to gpt-6.3-astra", usage: usage(0, 0) } });
    const result = await cwVideo.finalVideoAnalysis({ timelines: [], transcript: "", caseContext: "", segmentUrls: [], filename: "a.mp4" }, {});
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

  const ok = (value: string): cwVideo.VideoCallResult<string> => ({ status: "ok", value, retryAfterS: null, error: null, totals: { tokensIn: 10, tokensOut: 1, costUsd: 0.01 } });
  const later: cwVideo.VideoCallResult<string> = { status: "retry_later", value: null, retryAfterS: null, error: "429", totals: { tokensIn: 0, tokensOut: 0, costUsd: 0 } };

  beforeEach(() => {
    restore = stashAll([
      [VideoAnalysisRepo, ["findByDocument", "findDocument", "acquireLease", "renewLease", "releaseLease", "update", "addTotals", "listSegments", "createSegments", "finishSegment", "findById", "upsertForDocument", "findCaseForContext"]],
      [cwVideo, ["analyzeVideoSegment", "finalVideoAnalysis"]],
      [s3, ["getPresignedGetUrl", "downloadObjectToTempFile"]],
      [videoSplit, ["probeVideo", "sha256File"]],
      [ConsentSvc, ["mayRunAi"]],
      [TenantSettingSvc, ["isBigVideosAllowed"]],
      [DocumentChunkRepo, ["findTextFrom"]],
      [VideoAnalysisSvc as any, ["appendSegmentChunks", "writePrefix", "split"]],
      [sqs, ["sendMessage"]],
    ]);
    job = {
      id: "job-1", documentId: "doc-1", status: "PENDING", holdReason: null, attempts: 0, nextAttemptAt: null, durationSec: 600,
      estimatedCostUsd: 4, segmentCount: 3, segmentsDone: 1, prefixChunkCount: 0, analysisText: null, costUsd: 0,
    };
    segments = [
      { id: "s0", segmentIndex: 0, startSec: 0, endSec: 245, s3Key: "video-segments/doc-1/0.mkv", timeline: "already done" },
      { id: "s1", segmentIndex: 1, startSec: 240, endSec: 485, s3Key: "video-segments/doc-1/1.mkv", timeline: null },
      { id: "s2", segmentIndex: 2, startSec: 480, endSec: 600, s3Key: "video-segments/doc-1/2.mkv", timeline: null },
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
      finishSegment: async (_j: string, segId: string, timeline: string) => {
        segments.find((s) => s.id === segId).timeline = timeline;
        job.segmentsDone += 1;
        return { ...job };
      },
      findById: async () => ({ ...job }),
      upsertForDocument: async (id: string) => void enqueued.push(`upsert ${id}`),
      findCaseForContext: async () => null,
    });
    Object.assign(cwVideo as any, {
      analyzeVideoSegment: async (req: { index: number }) => {
        segmentCalls.push(req.index);
        return segmentAnswer(req.index);
      },
      finalVideoAnalysis: async () => finalAnswer,
    });
    Object.assign(s3 as any, { getPresignedGetUrl: async (k: string) => `https://signed/${k}` });
    (ConsentSvc as any).mayRunAi = async () => true;
    (TenantSettingSvc as any).isBigVideosAllowed = async () => false;
    (DocumentChunkRepo as any).findTextFrom = async () => "transcript";
    Object.assign(VideoAnalysisSvc as any, {
      appendSegmentChunks: async () => {},
      writePrefix: async () => void (prefixWrites += 1),
      split: async () => {},
    });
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

  it("never analyzes a KR video", async () => {
    doc.organization.tenant.code = "KR";
    expect((await VideoAnalysisSvc.run("doc-1", ctx)).kind).to.equal("gone");
    expect(segmentCalls).to.deep.equal([]);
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

  it("queues a video once it's indexed, but never a KR one or an audio file", async () => {
    await VideoAnalysisSvc.enqueueForDocument({ id: "v", mimeType: "video/mp4", name: "a.mp4" }, "PH", "https://sqs/q");
    await VideoAnalysisSvc.enqueueForDocument({ id: "kr", mimeType: "video/mp4", name: "a.mp4" }, "KR", "https://sqs/q");
    await VideoAnalysisSvc.enqueueForDocument({ id: "a", mimeType: "audio/mpeg", name: "a.mp3" }, "PH", "https://sqs/q");
    expect(enqueued).to.deep.equal(["upsert v", "send v"]);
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

  it("removes the segment files of deleted documents only", async () => {
    const restore = stashAll([[prisma.document, ["findMany"]]]);
    (prisma.document as any).findMany = async () => [{ id: "live" }];
    const removed: string[] = [];
    try {
      const count = await purgeOrphanVideoSegments(
        async (key: string) => void removed.push(key),
        async () => [
          { key: "video-segments/live/0.mkv", lastModified: new Date() },
          { key: "video-segments/gone/0.mkv", lastModified: new Date() },
          { key: "video-segments/gone/1.mkv", lastModified: new Date() },
        ],
      );
      expect(count).to.equal(2);
    } finally {
      restore();
    }
    expect(removed).to.deep.equal(["video-segments/gone/0.mkv", "video-segments/gone/1.mkv"]);
  });
});
