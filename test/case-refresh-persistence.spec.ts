import { randomUUID } from "node:crypto";
import { expect } from "chai";
import prisma from "../src/lib/prisma";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import DocumentRepo from "../src/repositories/document.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import { prepareRefreshProgress, recordRefreshStep, refreshCorpus } from "../src/utils/case-refresh-progress";
import { RefreshOutcome } from "../src/types/case-refresh";
import { assertCaseRefreshCurrent, caseRefreshInputs } from "../src/services/case-refresh-write";

describe("case refresh persistence (local Postgres)", () => {
  let caseId: string;
  let userId: string;

  beforeEach(async () => {
    const handle = `refresh-${randomUUID()}`;
    const user = await prisma.user.create({ data: { email: `${handle}@example.test`, username: handle } });
    userId = user.id;
    const subject = await prisma.case.create({ data: { caseName: "Synthetic refresh fixture", userId } });
    caseId = subject.id;
  });

  afterEach(async () => {
    await prisma.aiGenerationJob.deleteMany({ where: { subjectId: caseId } });
    await prisma.document.deleteMany({ where: { caseId } });
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("allows one lock and one execution across concurrent automatic and manual claims", async () => {
    const begins = await Promise.allSettled([
      AiGenerationLockSvc.begin(caseId, "caseRefresh"), AiGenerationLockSvc.begin(caseId, "caseRefresh"),
    ]);
    expect(begins.filter((result) => result.status === "fulfilled")).to.have.length(1);
    const row = (await AiGenerationLockSvc.getStatus(caseId, "caseRefresh"))!;
    const expected = { startedAt: row.startedAt, heartbeatAt: row.heartbeatAt };
    const claims = await Promise.all([
      AiGenerationJobRepo.claimRefresh(caseId, "worker-a", expected), AiGenerationJobRepo.claimRefresh(caseId, "worker-b", expected),
    ]);
    expect(claims).to.have.members([true, false]);
  });

  it("retains completed steps across reclaim and fences writes by the expired worker", async () => {
    const row = await AiGenerationJobRepo.create(caseId, "caseRefresh");
    const expected = { startedAt: row.startedAt, heartbeatAt: row.heartbeatAt };
    expect(await AiGenerationJobRepo.claimRefresh(caseId, "expired", expected)).to.equal(true);
    const corpus = refreshCorpus([]);
    const progress = prepareRefreshProgress(null, corpus, null);
    recordRefreshStep(progress, "findings", { status: "succeeded" }, 1);
    expect(await AiGenerationJobRepo.saveRefreshProgress(caseId, "expired", progress)).to.equal(true);
    await prisma.aiGenerationJob.update({
      where: { id: row.id }, data: { heartbeatAt: new Date(Date.now() - 15 * 60_000) },
    });

    const attempts = await Promise.allSettled([
      AiGenerationLockSvc.begin(caseId, "caseRefresh"), AiGenerationLockSvc.begin(caseId, "caseRefresh"),
    ]);
    expect(attempts.filter((result) => result.status === "fulfilled")).to.have.length(1);
    const reclaimed = (await AiGenerationLockSvc.getStatus(caseId, "caseRefresh"))!;
    expect(reclaimed.refreshProgress).to.deep.include({ steps: progress.steps });
    await AiGenerationJobRepo.touchHeartbeat(caseId, "caseRefresh", "expired");
    const staleFinish = await AiGenerationLockSvc.finish(caseId, "caseRefresh", "DONE", undefined, "expired")
      .catch((err) => err);
    expect(staleFinish).to.have.property("code", "P2025");
    expect(await AiGenerationJobRepo.claimRefresh(caseId, "current", { startedAt: reclaimed.startedAt, heartbeatAt: null })).to.equal(true);
    expect(await AiGenerationJobRepo.saveRefreshProgress(caseId, "expired", progress)).to.equal(false);
    expect(await AiGenerationJobRepo.completeRefresh(caseId, "expired", { partial: false, steps: {} }, corpus, progress, true)).to.equal(false);
    const rejected = await caseRefreshInputs.run({ caseId, workerId: "expired", corpus }, () =>
      assertCaseRefreshCurrent(caseId).catch((err) => err),
    );
    expect(rejected).to.have.property("code", "CASE_REFRESH_SUPERSEDED");
  });

  it("persists partial outcomes without advancing stamps and rejects a re-extracted or changed corpus", async () => {
    const document = await prisma.document.create({
      data: { caseId, userId, name: "Legal fixture", ragStatus: "READY", witnessesExtractedAt: new Date(), damagesExtractedAt: new Date() },
    });
    const row = await AiGenerationJobRepo.create(caseId, "caseRefresh");
    await AiGenerationJobRepo.claimRefresh(caseId, "worker", { startedAt: row.startedAt, heartbeatAt: null });
    const corpus = refreshCorpus(await DocumentRepo.listAllByCase(caseId));
    const progress = prepareRefreshProgress(null, corpus, null);
    const outcome: RefreshOutcome = {
      partial: true, steps: { reconstructionEvents: { status: "succeeded" }, findings: { status: "failed", reason: "unsupported", retryable: false } },
    };
    expect(await AiGenerationJobRepo.completeRefresh(caseId, "worker", outcome, corpus, progress, false)).to.equal(true);
    expect(AiGenerationLockSvc.serializeStatus(await AiGenerationLockSvc.getStatus(caseId, "caseRefresh"))).to.deep.include({ refreshOutcome: outcome });
    expect(await prisma.case.findUnique({ where: { id: caseId } })).to.include({ lastRefreshedAt: null, readySetFingerprint: null });

    const reextracted = await DocumentRepo.updateRagStatus(document.id, "READY");
    expect(reextracted).to.include({ witnessesExtractedAt: null, damagesExtractedAt: null });
    expect(await AiGenerationJobRepo.completeRefresh(caseId, "worker", outcome, corpus, progress, true)).to.equal(false);
    const revised = refreshCorpus(await DocumentRepo.listAllByCase(caseId));
    expect(revised.key).not.to.equal(corpus.key);
    expect(revised.fingerprint).to.equal(corpus.fingerprint);
    await prisma.document.create({ data: { caseId, userId, name: "Added during generation", ragStatus: "READY" } });
    expect(await AiGenerationJobRepo.completeRefresh(caseId, "worker", outcome, revised, progress, true)).to.equal(false);
    expect(await prisma.case.findUnique({ where: { id: caseId } })).to.include({ lastRefreshedAt: null, readySetFingerprint: null });
  });

  it("advances both successful stamps only for the current corpus", async () => {
    const document = await prisma.document.create({ data: { caseId, userId, name: "Legal fixture", ragStatus: "PENDING" } });
    await DocumentRepo.updateRagStatus(document.id, "READY");
    const row = await AiGenerationJobRepo.create(caseId, "caseRefresh");
    await AiGenerationJobRepo.claimRefresh(caseId, "worker", { startedAt: row.startedAt, heartbeatAt: null });
    const corpus = refreshCorpus(await DocumentRepo.listAllByCase(caseId));
    const progress = prepareRefreshProgress(null, corpus, null);

    expect(await AiGenerationJobRepo.completeRefresh(caseId, "worker", { partial: false, steps: {} }, corpus, progress, true)).to.equal(true);
    const subject = await prisma.case.findUnique({ where: { id: caseId } });
    expect(subject?.readySetFingerprint).to.equal(corpus.fingerprint);
    expect(subject?.lastRefreshedAt).to.be.instanceOf(Date);
    const job = await AiGenerationLockSvc.getStatus(caseId, "caseRefresh");
    expect(job?.refreshProgress).to.include({ successfulKey: corpus.key, settled: true });
  });
});
