/** The status the panels poll closes out a run the server never finished (it restarted mid-run),
 * so a panel doesn't show "updating" forever. Repository and access check are monkeypatched. */
import { expect } from "chai";
import { Prisma } from "@prisma/client";
import { describe, it, beforeEach, afterEach } from "mocha";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import CaseAccess from "../src/utils/case-access";
import axios from "axios";
import { AI_JOB_TIMED_OUT_MESSAGE, aiJobMaxRunMs, HEARTBEAT_INTERVAL_MS, HEARTBEAT_STALE_AFTER_MS, STALE_AFTER_MS } from "../src/constants";
import { currentAiJobSignal, runWithAiJobSignal } from "../src/lib/ai-job-abort";
import HttpError from "../src/utils/http-error";
import "../src/utils/chatWonder";

describe("AiGenerationLockSvc.getStatusForCase", () => {
  let restore: (() => void)[];
  let row: Record<string, any> | null;
  let finished: { status: string; error?: string }[];

  function patch(target: object, key: string, value: unknown) {
    const original = (target as any)[key];
    (target as any)[key] = value;
    restore.push(() => ((target as any)[key] = original));
  }

  beforeEach(() => {
    restore = [];
    finished = [];
    patch(CaseAccess, "loadAccessibleCase", async () => ({ id: "case-1" }));
    patch(AiGenerationJobRepo, "findBySubjectAndKind", async () => (row ? { ...row } : null));
    patch(AiGenerationJobRepo, "updateStatus", async (_s: string, _k: string, status: string, error?: string) => {
      finished.push({ status, error });
      row = { ...row, status, error, finishedAt: new Date() };
      return row;
    });
    patch(AiGenerationLockSvc as any, "emit", () => {});
  });

  afterEach(() => {
    restore.reverse().forEach((fn) => fn());
    delete process.env.AI_JOB_MAX_RUN_MINUTES;
    delete process.env.AI_JOB_MAX_RUN_MINUTES_CASE_REFRESH;
  });

  it("reports a run that stopped long ago as failed, so the panel offers a retry", async () => {
    row = { subjectId: "case-1", kind: "timelineGenerate", status: "IN_PROGRESS", startedAt: new Date(Date.now() - STALE_AFTER_MS - 60_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "timelineGenerate");
    expect(status).to.include({ status: "FAILED" });
    expect(finished).to.have.length(1);
  });

  it("leaves a run that is still within its time alone", async () => {
    row = { subjectId: "case-1", kind: "timelineGenerate", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 60_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "timelineGenerate");
    expect(status).to.include({ status: "IN_PROGRESS" });
    expect(finished).to.deep.equal([]);
  });

  it("leaves a long analysis refresh alone while its heartbeat is fresh", async () => {
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 20 * 60_000), heartbeatAt: new Date(Date.now() - 20_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "caseRefresh");
    expect(status).to.include({ status: "IN_PROGRESS" });
    expect(finished).to.deep.equal([]);
  });

  it("closes a run whose heartbeat went silent — the API restarted mid-run — so the header doesn't stay on", async () => {
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 5 * 60_000), heartbeatAt: new Date(Date.now() - HEARTBEAT_STALE_AFTER_MS - 10_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "caseRefresh");
    expect(status).to.include({ status: "FAILED" });
  });

  it("refuses a second run while the first one's heartbeat is fresh, and reclaims the lock once it has gone silent", async () => {
    patch(AiGenerationJobRepo, "create", async () => {
      throw new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" });
    });
    let reclaimed = 0;
    patch(AiGenerationJobRepo, "markInProgress", async () => (reclaimed++, { ...row, status: "IN_PROGRESS", startedAt: new Date(), heartbeatAt: null }));

    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 30 * 60_000), heartbeatAt: new Date(Date.now() - 10_000) };
    let error: any;
    await AiGenerationLockSvc.begin("case-1", "caseRefresh").catch((err) => (error = err));
    expect(error?.statusCode).to.equal(409);

    row = { ...row, heartbeatAt: new Date(Date.now() - HEARTBEAT_STALE_AFTER_MS - 10_000) };
    await AiGenerationLockSvc.begin("case-1", "caseRefresh");
    expect(reclaimed).to.equal(1);
  });

  it("stamps the heartbeat while the work runs and stops once it has finished", async () => {
    const beats: number[] = [];
    patch(AiGenerationJobRepo, "touchHeartbeat", async () => void beats.push(Date.now()));
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date() };
    await AiGenerationLockSvc.finishWith("case-1", "caseRefresh", async () => "ok");
    const afterFinish = beats.length;
    expect(afterFinish).to.equal(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(beats.length).to.equal(afterFinish);
    expect(HEARTBEAT_INTERVAL_MS).to.be.lessThan(HEARTBEAT_STALE_AFTER_MS / 2);
  });

  it("closes an analysis refresh past its time limit even though its heartbeat is fresh, so the Studio cards stop showing Updating", async () => {
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 71 * 60_000), heartbeatAt: new Date(Date.now() - 20_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "caseRefresh");
    expect(status).to.include({ status: "FAILED", error: AI_JOB_TIMED_OUT_MESSAGE });
    expect(finished).to.deep.equal([{ status: "FAILED", error: AI_JOB_TIMED_OUT_MESSAGE }]);
  });

  it("gives a run that may have waited in the queue that wait on top of its limit, so the worker's own timer ends it first", async () => {
    row = { subjectId: "case-1", kind: "timelineGenerate", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 35 * 60_000), heartbeatAt: new Date(Date.now() - 20_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "timelineGenerate");
    expect(status).to.include({ status: "IN_PROGRESS" });
    expect(finished).to.deep.equal([]);
    expect(STALE_AFTER_MS).to.equal(10 * 60_000);
  });

  it("gives the whole case analysis twice the limit, and lets any kind be set on its own", async () => {
    expect(aiJobMaxRunMs("timelineGenerate")).to.equal(30 * 60_000);
    expect(aiJobMaxRunMs("caseRefresh")).to.equal(60 * 60_000);
    process.env.AI_JOB_MAX_RUN_MINUTES = "20";
    expect(aiJobMaxRunMs("timelineGenerate")).to.equal(20 * 60_000);
    expect(aiJobMaxRunMs("caseRefresh")).to.equal(40 * 60_000);
    process.env.AI_JOB_MAX_RUN_MINUTES_CASE_REFRESH = "90";
    expect(aiJobMaxRunMs("caseRefresh")).to.equal(90 * 60_000);
    expect(aiJobMaxRunMs("timelineGenerate")).to.equal(20 * 60_000);

    // The poll uses the same per-kind limit: 50 minutes is past a timeline's but not the analysis's.
    delete process.env.AI_JOB_MAX_RUN_MINUTES;
    delete process.env.AI_JOB_MAX_RUN_MINUTES_CASE_REFRESH;
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 50 * 60_000), heartbeatAt: new Date(Date.now() - 20_000) };
    expect(await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "caseRefresh")).to.include({ status: "IN_PROGRESS" });
    row = { ...row, kind: "timelineGenerate" };
    expect(await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "timelineGenerate")).to.include({ status: "FAILED" });
  });

  it("keeps the old behaviour when AI_JOB_MAX_RUN_MINUTES is 0", async () => {
    process.env.AI_JOB_MAX_RUN_MINUTES = "0";
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(Date.now() - 150 * 60_000), heartbeatAt: new Date(Date.now() - 20_000) };
    const status = await AiGenerationLockSvc.getStatusForCase("case-1", "u1", "caseRefresh");
    expect(status).to.include({ status: "IN_PROGRESS" });
    expect(finished).to.deep.equal([]);
  });

  it("fails a run that passes its time limit, stops its heartbeat, and drops the work's late result", async () => {
    process.env.AI_JOB_MAX_RUN_MINUTES = String(50 / 60_000); // 50 ms
    const beats: number[] = [];
    patch(AiGenerationJobRepo, "touchHeartbeat", async () => void beats.push(Date.now()));
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date() };
    let error: any;
    await AiGenerationLockSvc.finishWith("case-1", "caseRefresh", () => new Promise((resolve) => setTimeout(() => resolve("late"), 200)))
      .catch((err) => (error = err));
    expect(error?.message).to.equal(AI_JOB_TIMED_OUT_MESSAGE);
    expect(finished).to.deep.equal([{ status: "FAILED", error: AI_JOB_TIMED_OUT_MESSAGE }]);
    const afterFail = beats.length;
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(beats.length).to.equal(afterFail);
    expect(finished).to.have.length(1);
  });

  it("stops the work it timed out: its abort signal fires, and the error is a 504 for a request that ran it", async () => {
    process.env.AI_JOB_MAX_RUN_MINUTES = String(30 / 60_000); // 30 ms
    patch(AiGenerationJobRepo, "touchHeartbeat", async () => {});
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date() };
    let seen: AbortSignal | undefined;
    let error: any;
    await AiGenerationLockSvc.finishWith("case-1", "caseRefresh", () => {
      seen = currentAiJobSignal();
      return new Promise(() => {});
    }).catch((err) => (error = err));
    expect(seen?.aborted).to.equal(true);
    expect(seen?.reason).to.equal(error);
    expect(error).to.be.instanceOf(HttpError);
    expect(error).to.include({ statusCode: 504, code: "AI_JOB_TIMED_OUT" });
  });

  it("hands a job's abort signal to its Chat Wonder REST calls, and only to those", async () => {
    const seen: { url?: string; signal?: unknown }[] = [];
    const adapter = async (config: any) => {
      seen.push({ url: config.url, signal: config.signal });
      return { data: {}, status: 200, statusText: "OK", headers: {}, config };
    };
    const controller = new AbortController();
    const base = process.env.CHAT_WONDER_API_URL as string;
    await runWithAiJobSignal(controller.signal, async () => {
      await axios.post(`${base}/chat`, {}, { adapter });
      await axios.get("http://elsewhere.example/x", { adapter });
    });
    await axios.post(`${base}/chat`, {}, { adapter });
    expect(seen[0].signal).to.equal(controller.signal);
    expect(seen[1].signal).to.equal(undefined);
    expect(seen[2].signal).to.equal(undefined);
  });

  it("names the time limit, not the generic refresh failure, for a refresh worker's run", async () => {
    process.env.AI_JOB_MAX_RUN_MINUTES = String(30 / 60_000); // 30 ms
    patch(AiGenerationJobRepo, "touchHeartbeat", async () => {});
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date(), refreshWorkerId: "w1" };
    await AiGenerationLockSvc.finishWith("case-1", "caseRefresh", () => new Promise(() => {}), "w1").catch(() => undefined);
    expect(finished).to.deep.equal([{ status: "FAILED", error: AI_JOB_TIMED_OUT_MESSAGE }]);
  });

  it("finishes a run inside its time limit as before", async () => {
    process.env.AI_JOB_MAX_RUN_MINUTES = String(500 / 60_000);
    patch(AiGenerationJobRepo, "touchHeartbeat", async () => {});
    row = { subjectId: "case-1", kind: "caseRefresh", status: "IN_PROGRESS", startedAt: new Date() };
    const result = await AiGenerationLockSvc.finishWith("case-1", "caseRefresh", async () => "ok");
    expect(result).to.equal("ok");
    expect(finished).to.deep.equal([{ status: "DONE", error: undefined }]);
  });
});
