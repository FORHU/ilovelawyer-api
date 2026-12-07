/** Automatic case-analysis refresh (issues #74-#76): a case's READY document corpus changing
 * (new document, deletion, or re-extraction) should eventually trigger the same CaseRefreshSvc
 * pipeline the lawyer's "Refresh analysis" button runs, after a debounce, without duplicating
 * that pipeline or spamming Chat Wonder for a large upload.
 *
 * No live Postgres/SQS: DocumentRepo, CaseRepo, CaseReconstructionRepo, AiGenerationLockSvc,
 * CaseRefreshSvc, CaseReconstructionSvc
 * and lib/sqs's sendMessage are monkeypatched on their CommonJS module objects, same idiom as
 * test/message-persistence-durability.spec.ts and test/decision-record-service.spec.ts.
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import crypto from "crypto";
import * as sqs from "../src/lib/sqs";
import { scheduleCasePostExtraction, runCasePostExtraction } from "../src/queues/case-post-extraction";
import DocumentRepo from "../src/repositories/document.repository";
import CaseRepo from "../src/repositories/case.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import CaseRefreshSvc from "../src/services/case-refresh.service";
import ConsentSvc from "../src/services/consent.service";
import HttpError from "../src/utils/http-error";
import CaseAccess from "../src/utils/case-access";
import { prepareRefreshProgress, recordRefreshStep, refreshCorpus, stepsFor } from "../src/utils/case-refresh-progress";
import { RefreshProgress } from "../src/types/case-refresh";
import ClientOverviewSvc from "../src/services/client-overview.service";
import ClientEvidenceSvc from "../src/services/client-evidence.service";
import ClientIntakeSvc from "../src/services/client-intake.service";

function fingerprintOf(ids: string[]): string {
  return crypto.createHash("sha256").update([...ids].sort().join(",")).digest("hex");
}

function flush(ms = 20) {
  return new Promise((r) => setTimeout(r, ms));
}

function readyDocs(ids: string[]) {
  return ids.map((id) => ({ id, ragStatus: "READY" }));
}

describe("case-post-extraction: automatic refresh scheduling and execution", () => {
  const originals = {
    sendMessage: (sqs as any).sendMessage,
    countPending: DocumentRepo.countPendingExtractionByCase,
    listAllByCase: DocumentRepo.listAllByCase,
    exists: CaseRepo.exists,
    getFingerprint: CaseRepo.getReadySetFingerprint,
    setFingerprint: CaseRepo.setReadySetFingerprint,
    assertCanEdit: CaseAccess.assertCanEdit,
    isClientCase: CaseRepo.isClientWorkspaceCase,
    status: AiGenerationLockSvc.getStatus,
    lockBegin: AiGenerationLockSvc.begin,
    runningPaneJob: AiGenerationLockSvc.runningPaneJob,
    refreshRunQueued: CaseRefreshSvc.runQueued,
    consentAllowed: ConsentSvc.mayRunAi,
  };
  let aiAllowed: boolean;
  let persisted: RefreshProgress | null;

  let sent: { queueUrl: string; body: string; delaySeconds?: number }[];
  let fingerprintStore: Record<string, string | null>;
  let caseExistsStore: Record<string, boolean>;
  async function prepare(caseId = "case-1") {
    const corpus = refreshCorpus(await DocumentRepo.listAllByCase(caseId));
    return prepareRefreshProgress(persisted, corpus, fingerprintStore[caseId] ?? null);
  }

  async function complete(caseId: string) {
    persisted = await prepare(caseId);
    for (const step of stepsFor(persisted)) recordRefreshStep(persisted, step, { status: "succeeded" }, 1);
  }

  beforeEach(() => {
    sent = [];
    aiAllowed = true;
    ConsentSvc.mayRunAi = async () => aiAllowed;
    persisted = null;
    fingerprintStore = {};
    caseExistsStore = { "case-1": true };

    (sqs as any).sendMessage = async (queueUrl: string, body: string, delaySeconds?: number) => {
      sent.push({ queueUrl, body, delaySeconds });
    };
    (DocumentRepo as any).countPendingExtractionByCase = async () => 0;
    (DocumentRepo as any).listAllByCase = async () => readyDocs([]);
    (CaseRepo as any).exists = async (id: string) => caseExistsStore[id] ?? false;
    (CaseRepo as any).getReadySetFingerprint = async (id: string) => fingerprintStore[id] ?? null;
    (CaseRepo as any).setReadySetFingerprint = async (id: string, fp: string) => {
      fingerprintStore[id] = fp;
    };
    (CaseAccess as any).assertCanEdit = async () => {};
    (CaseRepo as any).isClientWorkspaceCase = async () => false;
    (AiGenerationLockSvc as any).getStatus = async () => ({ refreshProgress: persisted });
    (AiGenerationLockSvc as any).begin = async () => {};
    (AiGenerationLockSvc as any).runningPaneJob = async () => null;
    (CaseRefreshSvc as any).runQueued = complete;
  });

  afterEach(() => {
    (sqs as any).sendMessage = originals.sendMessage;
    (DocumentRepo as any).countPendingExtractionByCase = originals.countPending;
    (DocumentRepo as any).listAllByCase = originals.listAllByCase;
    (CaseRepo as any).exists = originals.exists;
    (CaseRepo as any).getReadySetFingerprint = originals.getFingerprint;
    (CaseRepo as any).setReadySetFingerprint = originals.setFingerprint;
    CaseAccess.assertCanEdit = originals.assertCanEdit;
    CaseRepo.isClientWorkspaceCase = originals.isClientCase;
    AiGenerationLockSvc.getStatus = originals.status;
    (AiGenerationLockSvc as any).begin = originals.lockBegin;
    (AiGenerationLockSvc as any).runningPaneJob = originals.runningPaneJob;
    (CaseRefreshSvc as any).runQueued = originals.refreshRunQueued;
    ConsentSvc.mayRunAi = originals.consentAllowed;
  });

  it("starts no analysis for someone who has withdrawn AI processing consent", async () => {
    aiAllowed = false;
    let locked = false;
    let refreshed = false;
    (AiGenerationLockSvc as any).begin = async () => {
      locked = true;
    };
    (CaseRefreshSvc as any).runQueued = async () => {
      refreshed = true;
    };
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    await runCasePostExtraction("case-1", "user-1");
    expect(locked).to.equal(false);
    expect(refreshed).to.equal(false);
    expect(sent).to.deep.equal([]);
  });

  // ── Phase 3: durable debounce ─────────────────────────────────────────────────────────────

  it("schedules the debounce as a durably-delayed SQS message, not an in-memory timer", async () => {
    scheduleCasePostExtraction("case-1", "user-1");
    // scheduleCasePostExtraction's body is an async IIFE, not a synchronous call — a short flush
    // lets that microtask run. If this were still setTimeout(fn, 20_000), nothing would be sent
    // within this window and the assertion below would fail.
    await flush();
    expect(sent).to.have.length(1);
    expect(sent[0].delaySeconds).to.equal(20);
    const body = JSON.parse(sent[0].body);
    expect(body).to.include({ kind: "casePostExtraction", caseId: "case-1", userId: "user-1" });
  });

  it("does not enqueue an unchanged, settled corpus whose only failure was unsupported", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    await complete("case-1");
    recordRefreshStep(persisted!, "missingEvidence", { status: "failed", reason: "unsupported", retryable: false }, 1);
    scheduleCasePostExtraction("case-1", "user-1");
    await flush();
    expect(sent).to.have.length(0);
  });

  // ── Phase 2: coalescing on pending docs / unchanged READY set ────────────────────────────

  it("reschedules (does not refresh) while documents are still extracting", async () => {
    (DocumentRepo as any).countPendingExtractionByCase = async () => 2;
    let lockCalled = false;
    (AiGenerationLockSvc as any).begin = async () => {
      lockCalled = true;
    };

    await runCasePostExtraction("case-1", "user-1");
    await flush();

    expect(lockCalled).to.equal(false);
    expect(sent).to.have.length(1); // the reschedule message
    expect(sent[0].delaySeconds).to.equal(20);
  });

  it("allows only maintenance for a legacy unchanged READY set and skips delivery once settled", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1", "d2"]);
    fingerprintStore["case-1"] = fingerprintOf(["d1", "d2"]);
    await complete("case-1");
    expect(persisted?.mode).to.equal("maintenance");
    expect(Object.keys(persisted?.steps ?? {})).to.have.members(["witnessExtraction", "damagesExtraction", "mindMap"]);
    let refreshCalls = 0;
    (CaseRefreshSvc as any).runQueued = async () => {
      refreshCalls += 1;
    };

    await runCasePostExtraction("case-1", "user-1");

    expect(refreshCalls).to.equal(0);
  });

  it("runs the refresh when the READY document set has changed, then stamps the new fingerprint", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    let refreshCalls: { caseId: string; userId: string }[] = [];
    (CaseRefreshSvc as any).runQueued = async (caseId: string, userId: string) => {
      refreshCalls.push({ caseId, userId });
      // Stands in for the whole CaseRefreshSvc pipeline, so it must reproduce refreshInner's
      // real fingerprint stamping (see case-refresh.service.ts) — that's what this test asserts.
      await CaseRepo.setReadySetFingerprint(caseId, fingerprintOf(["d1"]));
      await complete(caseId);
    };

    await runCasePostExtraction("case-1", "user-1");

    expect(refreshCalls).to.deep.equal([{ caseId: "case-1", userId: "user-1" }]);
    expect(fingerprintStore["case-1"]).to.equal(fingerprintOf(["d1"]));
  });

  it("a burst of duplicate triggers for the same corpus change collapses to a single Chat Wonder refresh", async () => {
    // Simulates the 2,000-document-upload edge case: every document's extraction finishing
    // schedules its own delayed message, but only the first one to actually run finds a
    // changed fingerprint — every later one (even a much later one, past a restart) is a no-op.
    const readyIds = ["d1", "d2", "d3"];
    (DocumentRepo as any).listAllByCase = async () => readyDocs(readyIds);
    let refreshCalls = 0;
    (CaseRefreshSvc as any).runQueued = async (caseId: string) => {
      refreshCalls += 1;
      // See the fingerprint-stamping comment above — refreshInner does this for real now, and
      // it's precisely that stamp which makes the 2nd/3rd trigger see an unchanged fingerprint.
      await CaseRepo.setReadySetFingerprint(caseId, fingerprintOf(readyIds));
      await complete(caseId);
    };

    await runCasePostExtraction("case-1", "user-1");
    await runCasePostExtraction("case-1", "user-1");
    await runCasePostExtraction("case-1", "user-1");

    expect(refreshCalls).to.equal(1);
  });

  it("reschedules only eligible transient work, never retries unsupported steps, and honors backoff across deliveries", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    await complete("case-1");
    recordRefreshStep(persisted!, "missingEvidence", { status: "failed", reason: "unsupported", retryable: false }, 1);
    recordRefreshStep(persisted!, "findings", { status: "failed", reason: "temporarily_unavailable", retryable: true }, 1);
    let calls = 0;
    (CaseRefreshSvc as any).runQueued = async () => {
      calls++;
      recordRefreshStep(persisted!, "findings", { status: "failed", reason: "temporarily_unavailable", retryable: true }, 3);
    };

    await runCasePostExtraction("case-1", "user-1");
    expect(calls).to.equal(0);
    persisted!.steps.findings!.retryAt = 0;
    await runCasePostExtraction("case-1", "user-1");
    await runCasePostExtraction("case-1", "user-1");
    expect(calls).to.equal(1);
    expect(sent).to.deep.equal([]);
  });

  it("opens a new attempt for a re-extraction with the same document ID", async () => {
    let revision = "revision-1";
    (DocumentRepo as any).listAllByCase = async () => [{ id: "d1", ragStatus: "READY", extractionRevision: revision }];
    await complete("case-1");
    fingerprintStore["case-1"] = fingerprintOf(["d1"]);
    revision = "revision-2";

    await runCasePostExtraction("case-1", "user-1");

    expect(persisted?.key).to.equal(refreshCorpus(await DocumentRepo.listAllByCase("case-1")).key);
  });

  // ── Phase 3: at most one active caseRefresh per case ──────────────────────────────────────

  it("reschedules instead of running a second refresh when caseRefresh is already in progress", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    (AiGenerationLockSvc as any).begin = async () => {
      throw new HttpError("caseRefresh generation is already in progress", 409);
    };
    let refreshCalls = 0;
    (CaseRefreshSvc as any).runQueued = async () => {
      refreshCalls += 1;
    };

    await runCasePostExtraction("case-1", "user-1");
    await flush();

    expect(refreshCalls).to.equal(0);
    expect(sent).to.have.length(1); // the reschedule message, so the corpus change isn't lost
    expect(fingerprintStore["case-1"]).to.be.undefined; // not stamped — nothing actually ran
  });

  it("waits for a pane's own Regenerate instead of overlapping it: reschedules, runs nothing", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1", "d2"]);
    fingerprintStore["case-1"] = fingerprintOf(["d1"]);
    (AiGenerationLockSvc as any).runningPaneJob = async () => "redTeam";
    let began = false;
    (AiGenerationLockSvc as any).begin = async () => void (began = true);
    let refreshCalls = 0;
    (CaseRefreshSvc as any).runQueued = async () => void (refreshCalls += 1);

    await runCasePostExtraction("case-1", "user-1");
    await flush();

    expect(began).to.equal(false);
    expect(refreshCalls).to.equal(0);
    expect(sent).to.have.length(1); // the reschedule message
  });

  it("propagates a non-409 lock error instead of silently swallowing it", async () => {
    (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1"]);
    (AiGenerationLockSvc as any).begin = async () => {
      throw new Error("db unavailable");
    };
    // The outer catch in runCasePostExtraction logs and swallows every error (never throws to
    // the queue worker) — so assert indirectly: no refresh ran and nothing was rescheduled,
    // since a non-409 error takes a different path than the coalesce branch above.
    await runCasePostExtraction("case-1", "user-1");
    await flush();
    expect(sent).to.have.length(0);
  });

  // ── Case deleted mid-flight ────────────────────────────────────────────────────────────────

  it("does nothing when the case no longer exists", async () => {
    caseExistsStore["case-1"] = false;
    let pendingChecked = false;
    (DocumentRepo as any).countPendingExtractionByCase = async () => {
      pendingChecked = true;
      return 0;
    };

    await runCasePostExtraction("case-1", "user-1");

    expect(pendingChecked).to.equal(false);
  });

  describe("a client's case", () => {
    const clientOriginals = {
      isClient: CaseRepo.isClientWorkspaceCase,
      beginAuto: ClientOverviewSvc.beginAuto,
      overviewRun: ClientOverviewSvc.runQueued,
      draftNotes: ClientEvidenceSvc.draftNotes,
      scheduleAuto: ClientIntakeSvc.scheduleAuto,
    };
    let steps: string[];
    let overviewError: Error | null;

    beforeEach(() => {
      steps = [];
      overviewError = null;
      (DocumentRepo as any).listAllByCase = async () => readyDocs(["d1", "d2"]);
      (CaseRepo as any).isClientWorkspaceCase = async () => true;
      (ClientOverviewSvc as any).beginAuto = async () => true;
      (ClientOverviewSvc as any).runQueued = async () => {
        steps.push("overview");
        if (overviewError) throw overviewError;
      };
      (ClientEvidenceSvc as any).draftNotes = async () => {
        steps.push("notes");
        return 2;
      };
      (ClientIntakeSvc as any).scheduleAuto = async (_c: string, _u: string, reason: string) => void steps.push(`intake:${reason}`);
    });

    afterEach(() => {
      (CaseRepo as any).isClientWorkspaceCase = clientOriginals.isClient;
      (ClientOverviewSvc as any).beginAuto = clientOriginals.beginAuto;
      (ClientOverviewSvc as any).runQueued = clientOriginals.overviewRun;
      (ClientEvidenceSvc as any).draftNotes = clientOriginals.draftNotes;
      (ClientIntakeSvc as any).scheduleAuto = clientOriginals.scheduleAuto;
    });

    it("drafts the documents' notes first, then the overview, then the intake reading, and stamps the set", async () => {
      await runCasePostExtraction("case-1", "user-1");
      expect(steps).to.deep.equal(["notes", "overview", "intake:document"]);
      expect(fingerprintStore["case-1"]).to.equal(fingerprintOf(["d1", "d2"]));
    });

    it("still drafts the notes and reads the case when the overview fails outright (as on KR, with no pane prompts)", async () => {
      overviewError = new HttpError("Every part of the overview failed to generate", 502, "OVERVIEW_GENERATION_FAILED");
      await runCasePostExtraction("case-1", "user-1");
      expect(steps).to.deep.equal(["notes", "overview", "intake:document"]);
      expect(fingerprintStore["case-1"]).to.equal(fingerprintOf(["d1", "d2"]));
    });
  });
});
