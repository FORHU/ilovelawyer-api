import { randomUUID } from "crypto";
import { expect } from "chai";
import { describe, it, before, after } from "mocha";
import prisma from "../src/lib/prisma";
import * as embedding from "../src/utils/embedding";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import VideoAnalysisSvc from "../src/services/video-analysis.service";

// Writes to the database: opt in with a dedicated database name, e.g. ilovelawyer_video_test
// (pgvector needed, as for every chunk), and RUN_VIDEO_DB_TESTS=1.
const isolatedDb = process.env.DATABASE_URL && /^\/ilovelawyer_video_(test|dev)$/.test(new URL(process.env.DATABASE_URL).pathname);
const describeDb = process.env.RUN_VIDEO_DB_TESTS === "1" && isolatedDb ? describe : describe.skip;

describeDb("video analysis chunks and charging (database)", function () {
  this.timeout(30_000);
  const userId = randomUUID();
  const documentId = randomUUID();
  const caseId = randomUUID();
  let jobId: string;
  const originalEmbed = embedding.embedTexts;

  const texts = async () =>
    (await DocumentChunkRepo.findByDocument(documentId)).map((c) => `${c.chunkIndex}:${c.chunkText.split("\n")[0].slice(0, 80)}`);

  before(async () => {
    (embedding as any).embedTexts = async (input: string[]) => input.map(() => Array.from({ length: 1536 }, () => 0.01));
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, create: { code: "PH", name: "PH" }, update: {} });
    await prisma.user.create({ data: { id: userId, tenantId: tenant.id, username: userId, email: `${userId}@example.com`, role: "LAWYER", approvalStatus: "ACTIVE" } });
    await prisma.case.create({ data: { id: caseId, userId, caseName: "Video case" } as any });
    await prisma.document.create({ data: { id: documentId, userId, caseId, name: "cctv.mp4", mimeType: "video/mp4", ragStatus: "READY" } });
    await DocumentChunkRepo.insertMany(
      ["transcript one", "transcript two", "transcript three"].map((t, i) => ({
        caseDocumentId: documentId, chunkIndex: i, chunkText: t, charCount: t.length, embedding: Array.from({ length: 1536 }, () => 0.02), pageNumber: 1,
      })),
    );
    jobId = (await prisma.videoAnalysisJob.create({ data: { documentId } })).id;
  });

  after(async () => {
    (embedding as any).embedTexts = originalEmbed;
    await prisma.llmUsage.deleteMany({ where: { userId } });
    await prisma.document.deleteMany({ where: { id: documentId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("indexes finished segments ahead of the transcript, then replaces them with the final analysis on top", async () => {
    await (VideoAnalysisSvc as any).appendSegmentChunks(jobId, documentId, "segment B text");
    await (VideoAnalysisSvc as any).appendSegmentChunks(jobId, documentId, "segment A text");
    expect(await texts()).to.deep.equal(["0:segment B text", "1:segment A text", "2:transcript one", "3:transcript two", "4:transcript three"]);
    expect((await prisma.videoAnalysisJob.findUniqueOrThrow({ where: { id: jobId } })).prefixChunkCount).to.equal(2);

    const job = await prisma.videoAnalysisJob.update({ where: { id: jobId }, data: { analysisText: "What the video shows." } });
    const segments = [
      { segmentIndex: 0, startSec: 0, endSec: 245, timeline: "A" },
      { segmentIndex: 1, startSec: 240, endSec: 300, timeline: "B" },
    ];
    await (VideoAnalysisSvc as any).writePrefix(job, { id: documentId }, segments);
    const after = await texts();
    const updated = await prisma.videoAnalysisJob.findUniqueOrThrow({ where: { id: jobId } });
    const n = updated.prefixChunkCount;
    // The analysis first, then each part's timeline in order, then the transcript, numbered through.
    expect(after[0]).to.match(/^0:\[AI-generated analysis of this video/);
    const seg1 = after.findIndex((t) => t.includes("[Video segment 1 of 2, 00:00:00 to 00:04:05"));
    const seg2 = after.findIndex((t) => t.includes("[Video segment 2 of 2"));
    expect(seg1).to.be.greaterThan(0);
    expect(seg2).to.be.greaterThan(seg1).and.lessThan(n);
    expect(after.slice(n)).to.deep.equal([`${n}:transcript one`, `${n + 1}:transcript two`, `${n + 2}:transcript three`]);
    expect(after.some((t) => t.includes("segment B text"))).to.equal(false);
    expect(await DocumentChunkRepo.findTextFrom(documentId, updated.prefixChunkCount, 10_000)).to.equal("transcript one\ntranscript two\ntranscript three");
  });

  it("splices nothing in while the transcript is being rewritten", async () => {
    const before = await texts();
    const { prefixChunkCount } = await prisma.videoAnalysisJob.findUniqueOrThrow({ where: { id: jobId } });
    await prisma.document.update({ where: { id: documentId }, data: { ragStatus: "PENDING" } });
    try {
      await (VideoAnalysisSvc as any).appendSegmentChunks(jobId, documentId, "segment C text");
      const job = await prisma.videoAnalysisJob.findUniqueOrThrow({ where: { id: jobId } });
      expect(await (VideoAnalysisSvc as any).writePrefix(job, { id: documentId }, [])).to.equal(false);
      expect(await texts()).to.deep.equal(before);
      expect(job.prefixChunkCount).to.equal(prefixChunkCount);
    } finally {
      await prisma.document.update({ where: { id: documentId }, data: { ragStatus: "READY" } });
    }
  });

  it("leaves a call recorded as not charged out of what the case and the user are charged", async () => {
    const row = { userId, caseId, provider: "OPENAI" as const, via: "chat-wonder", feature: "documentVideoAnalyze", source: "REPORTED" as const, inputTokens: 1, outputTokens: 1, totalTokens: 2 };
    await prisma.llmUsage.create({ data: { ...row, estimatedCostUsd: 2 } });
    await prisma.llmUsage.create({ data: { ...row, estimatedCostUsd: 5, chargedToUser: false } });
    expect(await LlmUsageRepo.sumCostUsd(caseId)).to.equal(2);
    expect((await LlmUsageRepo.chatWonderSpend(userId)).pricedUsd).to.equal(2);
  });
});
