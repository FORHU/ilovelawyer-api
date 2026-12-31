/** ClientIntakeSvc (docs/plans/client-side-compressed-meteor.md §3.1): GET/POST
 * /api/client/cases/:caseId/intake(/refresh), and the automatic trigger scheduleAuto. No live
 * Postgres: repositories/services are monkeypatched on their CommonJS module objects, same
 * idiom as test/client-case-overview.spec.ts. */
import { expect } from "chai";
import HttpError from "../src/utils/http-error";
import CaseAccess from "../src/utils/case-access";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientIntakeSvc, { fingerprintOf } from "../src/services/client-intake.service";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import ClientIntakeRepo, { INTAKE_WORDING } from "../src/repositories/client-intake.repository";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import CaseAreaSvc from "../src/services/case-area.service";
import ConsentRepo from "../src/repositories/consent.repository";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import { INTAKE_SOURCE_VALIDATION_VERSION } from "../src/utils/intake-document-provenance";

const findStoredIntake = ClientIntakeRepo.find;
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
    stash(ClientIntakeRepo, ["find", "findCaseForIntake", "claimDailyRun", "releaseDailyRun", "saveResult"]);
    stash(AiGenerationJobRepo, ["findBySubjectAndKind"]);
    stash(AiGenerationLockSvc, ["getStatus", "begin"]);
    stash(LlmUsageRepo, ["sumCostUsd"]);
    stash(IntakeChatRepo, ["listByCase"]);
    stash(CaseAreaSvc, ["refsOf"]);
    stash(AiGenerationQueue, ["enqueue"]);
    // No conversation has filed into these cases, so the filing review finds nothing to hold back.
    stash(prisma.clientConversation as any, ["findMany"]);
    (prisma.clientConversation as any).findMany = async () => [];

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

      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: currentFp, wording: INTAKE_WORDING });
      let result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("READY");
      expect(result.summary).to.equal("s");

      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: "a-stale-fingerprint", summaryDocumentIds: [] });
      result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("STALE");
      // Stale content is still shown — never blanked out just because it's out of date.
      expect(result.summary).to.equal("s");
    });

    it("reads a file saved before facts were worded for the case file as out of date, and opening it starts one re-read", async () => {
      // #879: an older file shows the client's own words ("I paid a £1,200 deposit") until it is read again.
      const data = { generatedAt: "2026-10-20T00:00:00.000Z", summary: "s", people: [], timeline: [], facts: [], goals: [], concerns: [], questionsForLawyer: [], deadlines: [], missing: [], conflicts: [], completeness: null };
      const currentFp = await fingerprintOf(intakeSource, null);
      let enqueued = 0;
      (AiGenerationQueue as any).enqueue = () => enqueued++;
      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: currentFp, summaryDocumentIds: [] });
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).status).to.equal("STALE");
      expect(enqueued, "an internal read starts nothing").to.equal(0);
      expect((await ClientIntakeSvc.get(workspace, CASE_ID, "user-1")).status, "the page follows the re-read").to.equal("RUNNING");
      expect(enqueued).to.equal(1);
    });

    it("is FAILED, not EMPTY, when the last run failed", async () => {
      (AiGenerationJobRepo as any).findBySubjectAndKind = async () => ({ status: "FAILED", startedAt: new Date(), heartbeatAt: new Date() });
      const result = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(result.status).to.equal("FAILED");
    });

    it("counts the current attachments in the summary before a newly uploaded file has been read", async () => {
      const fingerprint = await fingerprintOf(intakeSource, null);
      const source = { kind: "CLIENT", messageId: "opening", documentId: null, documentName: null, page: null };
      const data = { generatedAt: "2026-12-15T09:00:00Z", summary: "The tenant wants the deposit back. No attachment has been received.",
        people: [], timeline: [], facts: [], goals: [{ id: "goal", text: "Recover the deposit", sources: [source] }] };
      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint });
      (AiGenerationJobRepo as any).findBySubjectAndKind = async () => ({ status: "IN_PROGRESS", startedAt: new Date(), heartbeatAt: new Date() });
      intakeSource.documents.push({ id: "receipt", name: "Deposit receipt.pdf", ragStatus: "PENDING" });
      const pending = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(pending.status).to.equal("RUNNING");
      expect(pending.summary).to.include("Recover the deposit").and.include("1 file attached.").and.not.include("No attachment");
      intakeSource.documents[0].ragStatus = "READY";
      (AiGenerationJobRepo as any).findBySubjectAndKind = async () => null;
      const stale = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(stale.status).to.equal("STALE");
      expect(stale.summary).to.equal(pending.summary);
    });

    it("summarises both accepted corrections immediately, before and after attaching a receipt", async () => {
      const text = "His name is Mr Whitford, not Mr Whitfield. The deduction was £385, not £350.";
      const plan = JSON.stringify({ questions: [], turns: [{ id: "conversation", messageId: "edit", answer: text, edits: [
        { detail: "otherSide", value: "Mr Whitford", evidence: text, people: [{ name: "Mr Whitford", kind: "opponent" }],
          replace: { before: "Whitfield", after: "Whitford" } },
        { detail: "terms", value: "The deduction was £385.", evidence: text, replace: { before: "£350", after: "£385" } },
      ] }] });
      intakeSource.clientQuestions = { plan };
      const source = { kind: "CLIENT", messageId: "opening", documentId: null, documentName: null, page: null };
      const data = { summary: "Mr Whitfield kept £350. No receipt was attached.", timeline: [], facts: [], goals: [],
        people: [{ id: "landlord", name: "Mr Whitfield", kind: "opponent", role: "landlord", text: "landlord", sources: [source] }] };
      const db = { caseClientIntake: { findUnique: async () => ({ data: structuredClone(data), fingerprint: "old",
        case: { clientQuestions: { plan }, intakeMessages: [] } }) }, intakeMessage: { findMany: async () => [{ id: "opening" }, { id: "edit" }] } };
      ClientIntakeRepo.find = id => findStoredIntake(id, db as any);
      for (const count of [0, 1]) {
        if (count) intakeSource.documents.push({ id: "receipt", name: "Receipt.pdf", ragStatus: "PENDING" });
        const result = await ClientIntakeSvc.get(workspace, CASE_ID);
        expect(result.formFields.parties.map(p => p.name)).to.deep.equal(["Mr Whitford"]);
        expect(result.summary).to.include("Mr Whitford").and.include("£385").and.not.include("£350").and.not.include("Whitfield");
        if (count) expect(result.summary).to.include("1 file attached.").and.not.include("No receipt");
      }
    });

    it("reopens a legacy reader-only correction using message chronology even when the terms were saved out of order", async () => {
      const words = "The agent kept £165, not £150.";
      const term = (id: string, text: string) => ({ id, text, sources: [{ kind: "CLIENT", messageId: id, documentId: null, documentName: null, page: null }] });
      const data = { sourceValidationVersion: INTAKE_SOURCE_VALIDATION_VERSION, people: [], facts: [], timeline: [], goals: [], formFields: { roleAndTerms: [
        term("correction", words), term("opening", "The agent kept £150 from the bond"),
      ] } };
      // The file reads the message order from the case's own messages.
      const db = { caseClientIntake: { findUnique: async () => ({ data: structuredClone(data), fingerprint: "legacy",
        case: { clientQuestions: null, documents: [], intakeMessages: [{ id: "opening", content: "The agent kept £150 from the bond." }, { id: "correction", content: words }] } }) },
        intakeMessage: { findMany: async () => [{ id: "opening" }, { id: "correction" }] } };
      ClientIntakeRepo.find = id => findStoredIntake(id, db as any);
      const file = await ClientIntakeSvc.get(workspace, CASE_ID);
      expect(file.formFields.roleAndTerms.map(term => term.text)).to.deep.equal(["The agent kept £165 from the bond"]);
      expect(file.formFields.roleAndTerms[0]!.sources.map(source => source.messageId)).to.deep.equal(["opening", "correction"]);
      expect(data.formFields.roleAndTerms[0]!.text).to.equal(words);
    });

    it("retains the case paragraph while its attachments match, including a file still processing, and drops it when the file changes", async () => {
      const receipt = { id: "receipt", name: "Receipt.pdf", ragStatus: "PENDING" };
      intakeSource.documents = [receipt];
      const data = { generatedAt: "2026-12-15T09:00:00Z", summary: "The client disputes a deduction.", people: [], timeline: [], facts: [], goals: [] };
      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: "stale", summaryDocumentIds: [receipt.id] });
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).summary).to.equal("The client disputes a deduction. 1 file attached.");
      intakeSource.documents = [{ ...receipt, id: "replacement" }];
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).summary).to.equal("1 file attached.");
      intakeSource.documents = [];
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).summary).to.equal("0 files attached.");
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

    it("get() says when the case has used its AI budget, so the app can say why before Update is pressed (client#443)", async () => {
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).updates.budgetReached).to.equal(false);
      (LlmUsageRepo as any).sumCostUsd = async () => 1000;
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).updates.budgetReached).to.equal(true);
      // KR has no budget (#291).
      expect((await ClientIntakeSvc.get({ ...workspace, tenantCode: "KR" }, CASE_ID)).updates.budgetReached).to.equal(false);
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

    it("gives the claimed run back when another run took the lock between the check and the claim", async () => {
      (AiGenerationLockSvc as any).getStatus = async () => null;
      (AiGenerationLockSvc as any).begin = async () => {
        throw new HttpError("Already running", 409);
      };
      let released = 0;
      (ClientIntakeRepo as any).releaseDailyRun = async () => void released++;
      let enqueued = false;
      (AiGenerationQueue as any).enqueue = () => (enqueued = true);
      await ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID);
      expect(released).to.equal(1);
      expect(enqueued).to.equal(false);
    });

    it("gives the claimed run back when the intake worker can't be reached", async () => {
      (AiGenerationLockSvc as any).getStatus = async () => null;
      (AiGenerationLockSvc as any).begin = async () => {};
      stash(AiGenerationLockSvc, ["finish"]);
      (AiGenerationLockSvc as any).finish = async () => {};
      (AiGenerationQueue as any).enqueue = () => {
        throw new Error("queue down");
      };
      let released = 0;
      (ClientIntakeRepo as any).releaseDailyRun = async () => void released++;
      const err = await errorOf(ClientIntakeSvc.beginQueued(workspace, "user-1", CASE_ID));
      expect(err?.code).to.equal("INTAKE_WORKER_UNAVAILABLE");
      expect(released).to.equal(1);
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

    it("runs when the overview reads as out of date only because a file is still being read or failed to read", async () => {
      // #878: the fingerprint counts READY files only, but the overview reads as out of date
      // for any file it hasn't seen. Without a run, it waited for an unrelated change.
      intakeSource = { ...intakeSource, documents: [{ id: "receipt", name: "receipt.jpg", ragStatus: "FAILED", clientNote: null }] };
      const currentFp = await fingerprintOf(intakeSource, null);
      const data = { summary: "The client disputes a deduction.", people: [], timeline: [], facts: [], goals: [] };
      let enqueued = 0;
      (AiGenerationQueue as any).enqueue = () => enqueued++;
      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: currentFp, summaryDocumentIds: [], wording: INTAKE_WORDING });
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "evidence");
      expect(enqueued).to.equal(1);
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).status).to.equal("STALE");

      // Once a run has included the file, nothing is left to do: no loop on a file that never reads.
      (ClientIntakeRepo as any).find = async () => ({ data, fingerprint: currentFp, summaryDocumentIds: ["receipt"], wording: INTAKE_WORDING });
      await ClientIntakeSvc.scheduleAuto(CASE_ID, "user-1", "chat");
      expect(enqueued).to.equal(1);
      expect((await ClientIntakeSvc.get(workspace, CASE_ID)).status).to.equal("READY");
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
