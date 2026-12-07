/** CaseFindingAiSvc.scheduleIfOutdated: opening the Terminal on a case whose findings predate
 * FINDINGS_FORMAT_VERSION queues one findings-only regeneration. No live Postgres or SQS — repos,
 * the lock and the queue are monkeypatched, same idiom as contradiction-triage.spec.ts. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import CaseFindingAiSvc from "../src/services/case-finding-ai.service";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import DocumentRepo from "../src/repositories/document.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import CaseAccess from "../src/utils/case-access";
import HttpError from "../src/utils/http-error";
import { FINDINGS_FORMAT_VERSION } from "../src/constants";
import CaseAccess from "../src/utils/case-access";
import ConsentSvc from "../src/services/consent.service";

describe("CaseFindingAiSvc.scheduleIfOutdated", () => {
  const originals = {
    findJob: AiGenerationJobRepo.findBySubjectAndKind,
    listDocs: DocumentRepo.listAllByCase,
    tenant: CaseAccess.resolveTenantCode,
    begin: AiGenerationLockSvc.begin,
    enqueue: AiGenerationQueue.enqueue,
    assertCanEdit: CaseAccess.assertCanEdit,
    resolveTenant: CaseAccess.resolveTenantCode,
    aiConsent: ConsentSvc.mayRunAi,
  };
  let job: unknown;
  let docs: { ragStatus: string }[];
  let begun: string[];
  let enqueued: unknown[];
  let beginError: Error | null;

  beforeEach(() => {
    job = null;
    docs = [{ ragStatus: "READY" }];
    begun = [];
    enqueued = [];
    beginError = null;
    (AiGenerationJobRepo as any).findBySubjectAndKind = async () => job;
    (DocumentRepo as any).listAllByCase = async () => docs;
    CaseAccess.resolveTenantCode = async () => "UK";
    (AiGenerationLockSvc as any).begin = async (caseId: string, kind: string) => {
      if (beginError) throw beginError;
      begun.push(`${caseId}:${kind}`);
    };
    (AiGenerationQueue as any).enqueue = (j: unknown) => enqueued.push(j);
    (CaseAccess as any).assertCanEdit = async () => {};
    (CaseAccess as any).resolveTenantCode = async () => "PH";
    ConsentSvc.mayRunAi = async () => true;
  });
  afterEach(() => {
    (AiGenerationJobRepo as any).findBySubjectAndKind = originals.findJob;
    (DocumentRepo as any).listAllByCase = originals.listDocs;
    CaseAccess.resolveTenantCode = originals.tenant;
    (AiGenerationLockSvc as any).begin = originals.begin;
    (AiGenerationQueue as any).enqueue = originals.enqueue;
    CaseAccess.assertCanEdit = originals.assertCanEdit;
    CaseAccess.resolveTenantCode = originals.resolveTenant;
    ConsentSvc.mayRunAi = originals.aiConsent;
  });

  const caseRow = (findingsFormatVersion: number | null) => ({ id: "case-1", userId: "owner-1", findingsFormatVersion });

  it("does nothing for a case already on the current format", async () => {
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(FINDINGS_FORMAT_VERSION));
    expect(begun).to.deep.equal([]);
    expect(enqueued).to.deep.equal([]);
  });

  for (const tenant of ["UK", "PH"] as const) {
    it(`claims the lock and queues one regeneration for an older ${tenant} case`, async () => {
      CaseAccess.resolveTenantCode = async () => tenant;
      await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
      expect(begun).to.deep.equal(["case-1:caseFinding"]);
      expect(enqueued).to.deep.equal([{ kind: "caseFinding", caseId: "case-1", userId: "owner-1" }]);
    });
  }

  it("reopening a case with unsupported findings does not queue repeated repairs", async () => {
    (CaseAccess as any).resolveTenantCode = async () => "KR";
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    expect(begun).to.deep.equal([]);
    expect(enqueued).to.deep.equal([]);
  });

  it("doesn't queue again while a run holds the lock", async () => {
    beginError = new HttpError("already running", 409);
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(1));
    expect(enqueued).to.deep.equal([]);
  });

  it("skips a case with no READY documents", async () => {
    docs = [{ ragStatus: "PENDING" }];
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    expect(begun).to.deep.equal([]);
  });

  it("doesn't retry within an hour of a failed run, but does after", async () => {
    job = { status: "FAILED", finishedAt: new Date(Date.now() - 10 * 60 * 1000) };
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    expect(enqueued).to.have.length(0);

    job = { status: "FAILED", finishedAt: new Date(Date.now() - 2 * 60 * 60 * 1000) };
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    expect(enqueued).to.have.length(1);
  });

  it("never throws, even when a lookup fails", async () => {
    (DocumentRepo as any).listAllByCase = async () => {
      throw new Error("db down");
    };
    await CaseFindingAiSvc.scheduleIfOutdated(caseRow(null));
    expect(enqueued).to.deep.equal([]);
  });
});
