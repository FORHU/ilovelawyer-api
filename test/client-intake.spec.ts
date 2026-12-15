/** ClientIntakeSvc (docs/plans/client-side-compressed-meteor.md §3.1): GET/POST
 * /api/client/cases/:caseId/intake(/refresh), and the automatic trigger scheduleAuto. No live
 * Postgres: repositories/services are monkeypatched on their CommonJS module objects, same
 * idiom as test/client-case-overview.spec.ts. */
import { expect } from "chai";
import CaseAccess from "../src/utils/case-access";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientIntakeSvc, { fingerprintOf } from "../src/services/client-intake.service";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import CaseAreaSvc from "../src/services/case-area.service";
import ConsentRepo from "../src/repositories/consent.repository";
import AiGenerationQueue from "../src/queues/ai-generation.queue";

const stashed: (() => void)[] = [];
function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  stashed.push(() => saved.forEach(([k, v]) => ((target as any)[k] = v)));
}

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code };
  }
}

const workspace: ClientWorkspace = { id: "org-1", role: "OWNER", tenantCode: "UK" };
const CASE_ID = "case-1";

let caseRow: any;
let intakeSource: any;

describe("ClientIntakeSvc", () => {
  beforeEach(() => {
    stash(CaseAccess, ["resolveTenantCode"]);
    CaseAccess.resolveTenantCode = async () => "UK";
    stash(ClientCaseRepo, ["findById"]);
    stash(ClientIntakeRepo, ["find", "findCaseForIntake", "claimDailyRun", "saveResult"]);
    stash(AiGenerationJobRepo, ["findBySubjectAndKind"]);
    stash(AiGenerationLockSvc, ["getStatus", "begin"]);
    stash(LlmUsageRepo, ["sumCostUsd"]);
    stash(IntakeChatRepo, ["listByCase"]);
    stash(CaseAreaSvc, ["refsOf"]);
    stash(AiGenerationQueue, ["enqueue"]);

    caseRow = { id: CASE_ID, documents: [] };
    intakeSource = {
      id: CASE_ID,
      caseName: "Dismissal",
      caseAreas: ["EMPLOYMENT"],
      ukJurisdiction: "England and Wales",
      jurisdiction: "Leeds",
      clientSide: "CLAIMANT",
      notes: null,
      lawyerReadiness: null,
      parties: [],
      documents: [],
      consultationId: "c1",
    };

    (ClientCaseRepo as any).findById = async (id: string, orgId: string) => (id === CASE_ID && orgId === workspace.id ? caseRow : null);
    (ClientIntakeRepo as any).find = async () => null;
    (ClientIntakeRepo as any).findCaseForIntake = async () => intakeSource;
    (ClientIntakeRepo as any).claimDailyRun = async () => ({ leftToday: 4 });
    (ClientIntakeRepo as any).saveResult = async () => {};
    (AiGenerationJobRepo as any).findBySubjectAndKind = async () => null;
    (AiGenerationLockSvc as any).getStatus = async () => null;
    (AiGenerationLockSvc as any).begin = async () => {};
    (LlmUsageRepo as any).sumCostUsd = async () => 0;
    IntakeChatRepo.listByCase = async () => [];
    CaseAreaSvc.refsOf = async () => [{ code: "EMPLOYMENT", name: "Employment" }];
    (AiGenerationQueue as any).enqueue = () => {};
  });

  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("ownership", () => {
    it("get() 404s for another client's case", async () => {
      expect((await errorOf(ClientIntakeSvc.get({ ...workspace, id: "org-2" }, CASE_ID)))?.status).to.equal(404);
    });

    it("beginQueued() 404s for another client's case", async () => {
      expect((await errorOf(ClientIntakeSvc.beginQueued({ ...workspace, id: "org-2" }, "user-1", CASE_ID)))?.status).to.equal(404);
    });
  });

  describe("get()", () => {
    it("is EMPTY with no run yet", async () => {
      const result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("EMPTY");
      expect(result.generatedAt).to.be.null;
      expect(result.people).to.deep.equal([]);
    });

    it("is RUNNING while a live job is in progress", async () => {
      (AiGenerationJobRepo as any).findBySubjectAndKind = async () => ({ status: "IN_PROGRESS", startedAt: new Date(), heartbeatAt: new Date() });
      const result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("RUNNING");
      expect(result.updates.allowed).to.equal(false);
    });

    it("is READY with stored data matching the current fingerprint, STALE once it doesn't", async () => {
      const data = { generatedAt: "2026-10-20T00:00:00.000Z", summary: "s", people: [], timeline: [], facts: [], goals: [], concerns: [], questionsForLawyer: [], deadlines: [], missing: [], conflicts: [], completeness: null };
      const currentFp = await fingerprintOf(intakeSource, null);

      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: currentFp });
      let result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("READY");
      expect(result.summary).to.equal("s");

      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: "a-stale-fingerprint" });
      result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("STALE");
      // Stale content is still shown — never blanked out just because it's out of date.
      expect(result.summary).to.equal("s");
    });

    it("is FAILED, not EMPTY, when the last run failed", async () => {
      (AiGenerationJobRepo as any).findBySubjectAndKind = async () => ({ status: "FAILED", startedAt: new Date(), heartbeatAt: new Date() });
      const result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("FAILED");
    });
  });

  describe("beginQueued()", () => {
    it("finishes the claimed intake as failed when the worker cannot enqueue", async () => {
      stash(AiGenerationLockSvc, ["finish"]);
      let status = "";
      AiGenerationLockSvc.finish = async (_caseId, _kind, result) => { status = result; };
      AiGenerationQueue.enqueue = () => { throw new Error("Queue unavailable"); };
      const error = await errorOf(ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID));
      expect(error?.code).to.equal("INTAKE_WORKER_UNAVAILABLE");
      expect(status).to.equal("FAILED");
    });

    it("refuses with 402 once the case's AI budget is used up", async () => {
      (LlmUsageRepo as any).sumCostUsd = async () => 1000;
      const err = await errorOf(ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID));
      expect(err?.status).to.equal(402);
      expect(err?.code).to.equal("INTAKE_BUDGET_REACHED");
    });

    it("refuses with 429 once today's update cap is used", async () => {
      (ClientIntakeRepo as any).claimDailyRun = async () => null;
      const err = await errorOf(ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID));
      expect(err?.status).to.equal(429);
      expect(err?.code).to.equal("INTAKE_DAILY_LIMIT");
    });

    it("on KR, runs with the budget spent and today's cap used, and counts nothing (#291)", async () => {
      (LlmUsageRepo as any).sumCostUsd = async () => 1000;
      let claims = 0;
      (ClientIntakeRepo as any).claimDailyRun = async () => (claims++, null);
      let enqueued = false;
      (AiGenerationQueue as any).enqueue = () => (enqueued = true);
      await ClientIntakeSvc.beginQueued({ ...workspace, tenantCode: "KR" }, "user-1", CASE_ID);
      expect(enqueued).to.equal(true);
      expect(claims).to.equal(0);
    });

    it("on KR, get() always reports the full day's updates left (#291)", async () => {
      (ClientIntakeRepo as any).find = async () => ({ data: null, runDay: new Date(), runsOnDay: 99 });
      const result = await ClientIntakeSvc.get({ ...workspace, tenantCode: "KR" }, CASE_ID);
      expect(result.updates.leftToday).to.be.greaterThan(0);
    });

    it("enqueues a run and returns the current (still EMPTY) DTO", async () => {
      let enqueued: unknown;
      (AiGenerationQueue as any).enqueue = (job: unknown) => (enqueued = job);
      const result = await ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID);
      expect(enqueued).to.deep.equal({ kind: "clientIntake", caseId: CASE_ID, userId: "user-1" });
      expect(result.status).to.equal("EMPTY");
    });

    it("returns the same running job instead of enqueueing twice", async () => {
      (AiGenerationLockSvc as any).getStatus = async () => ({ status: "IN_PROGRESS", startedAt: new Date(), heartbeatAt: new Date() });
      let enqueueCount = 0;
      (AiGenerationQueue as any).enqueue = () => enqueueCount++;
      await ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID);
      expect(enqueueCount).to.equal(0);
    });
  });

  describe("scheduleAuto()", () => {
    it("tags the delivery with the generation that acquired the lock", async () => {
      const at = new Date("2026-12-01T09:00:00Z");
      (AiGenerationLockSvc as any).begin = async (_id: string, _kind: string, _expected: unknown, onStarted: Function) => onStarted(at);
      let enqueued: unknown;
      AiGenerationQueue.enqueue = (job) => { enqueued = job; };
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
      expect(enqueued).to.deep.equal({ kind: "clientIntake", caseId: CASE_ID, userId: "user-1", intakeStartedAt: at.toISOString() });
    });

    it("ignores a delivery from a replaced or completed generation", async () => {
      const at = new Date("2026-12-01T09:00:00Z");
      let status = "IN_PROGRESS", calls = 0;
      (AiGenerationLockSvc as any).getStatus = async () => ({ startedAt: at, status });
      stash(AiGenerationLockSvc, ["finishWith"]);
      (AiGenerationLockSvc as any).finishWith = async () => { calls++; };
      await ClientIntakeSvc.runQueued(CASE_ID, "user-1", new Date(at.getTime() - 1).toISOString());
      status = "DONE";
      await ClientIntakeSvc.runQueued(CASE_ID, "user-1", at.toISOString());
      expect(calls).to.equal(0);
    });

    it("never throws, even when the case can't be found", async () => {
      (ClientIntakeRepo as any).findCaseForIntake = async () => null;
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
    });

    it("skips the run when the stored fingerprint already matches this case's current one", async () => {
      const currentFp = await fingerprintOf(intakeSource, null);
      let enqueued = false;
      (AiGenerationQueue as any).enqueue = () => (enqueued = true);

      // Unchanged since the last run: nothing to do.
      (ClientIntakeRepo as any).find = async () => ({ fingerprint: currentFp });
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
      expect(enqueued).to.equal(false);

      // The case changed (a different stored fingerprint, or no run yet): schedules one.
      (ClientIntakeRepo as any).find = async () => ({ fingerprint: "a-stale-fingerprint" });
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
      expect(enqueued).to.equal(true);
    });

    it("queues one more reading when a correction arrives during a running extraction", async () => {
      const oldFingerprint = await fingerprintOf(intakeSource, "old");
      stash(AiGenerationLockSvc, ["finishWith"]);
      (AiGenerationLockSvc as any).finishWith = async () => oldFingerprint;
      (ClientIntakeRepo as any).find = async () => ({ fingerprint: oldFingerprint });
      let latest = "old", queued = 0;
      (IntakeChatRepo as any).listByCase = async () => [{ id: latest, role: "user", content: "Corrected amount", createdAt: new Date() }];
      (AiGenerationQueue as any).enqueue = () => { queued++; };
      await ClientIntakeSvc.runQueued(CASE_ID, "user-1");
      expect(queued).to.equal(0);
      latest = "correction";
      await ClientIntakeSvc.runQueued(CASE_ID, "user-1");
      expect(queued).to.equal(1);
    });

    it("skips once the case's AI budget is used up", async () => {
      (LlmUsageRepo as any).sumCostUsd = async () => 1000;
      let enqueued = false;
      (AiGenerationQueue as any).enqueue = () => (enqueued = true);
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "document");
      expect(enqueued).to.equal(false);
    });

    it("on KR, still runs once the case's AI budget is used up (#291)", async () => {
      intakeSource = { ...intakeSource, organization: { tenant: { code: "KR" } } };
      (LlmUsageRepo as any).sumCostUsd = async () => 1000;
      let enqueued = false;
      (AiGenerationQueue as any).enqueue = () => (enqueued = true);
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "document");
      expect(enqueued).to.equal(true);
    });

    it("does not count against the daily cap", async () => {
      let claimed = false;
      (ClientIntakeRepo as any).claimDailyRun = async () => {
        claimed = true;
        return { leftToday: 0 };
      };
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
      expect(claimed).to.equal(false);
    });
  });

  describe("the route", () => {
    let role: string;
    let sensitiveAgreed: boolean;
    const getRoute = (as: string) => request(app).get(`/api/client/cases/${CASE_ID}/intake`).set({ Authorization: `Bearer ${loginToken(as).accessToken}` });
    const postRoute = (as: string) => request(app).post(`/api/client/cases/${CASE_ID}/intake/refresh`).set({ Authorization: `Bearer ${loginToken(as).accessToken}` });

    beforeEach(() => {
      stash(prisma.user as any, ["findUnique"]);
      stash(ClientCaseSvc, ["workspaceFor"]);
      stash(ConsentRepo, ["find"]);
      role = "USER";
      sensitiveAgreed = true;
      (prisma.user as any).findUnique = async () => ({ role, name: "Sam Client", username: "sam.1234" });
      // AI processing never answered (on by default); sensitive information agreed unless a test says not.
      (ConsentRepo as any).find = async (_userId: string, purpose: string) =>
        purpose === "SENSITIVE_INFO" && sensitiveAgreed ? { withdrawnAt: null } : null;
      (ClientCaseSvc as any).workspaceFor = async (userId: string) => ({ ...workspace, id: userId === "other-client" ? "org-2" : workspace.id });
    });

    it("GET serves the client's own case", async () => {
      const res = await getRoute("client");
      expect(res.status).to.equal(200);
      expect(res.body.status).to.equal("EMPTY");
    });

    it("GET refuses a lawyer with 403 CLIENT_ACCOUNT_ONLY", async () => {
      role = "LAWYER";
      const res = await getRoute("lawyer");
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("CLIENT_ACCOUNT_ONLY");
    });

    it("GET 404s for another client", async () => {
      expect((await getRoute("other-client")).status).to.equal(404);
    });

    it("POST refresh enqueues a run and answers 202", async () => {
      const res = await postRoute("client");
      expect(res.status).to.equal(202);
      expect(res.body.status).to.equal("EMPTY");
    });

    it("POST refresh is refused until the client agrees to sensitive information (#699)", async () => {
      sensitiveAgreed = false;
      const res = await postRoute("client");
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("CONSENT_REQUIRED");
      expect(res.body.purpose).to.equal("SENSITIVE_INFO");
    });
  });
});
