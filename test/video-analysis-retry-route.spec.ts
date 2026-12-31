/** The lawyer app's "Try again" on a failed video analysis: POST
 * /my-cases/:caseId/documents/:documentId/video-analysis/retry re-drives a DEAD_LETTER job and
 * answers with the new status; any other state is refused with 409 and nothing is re-driven.
 * Access check, repositories and services are monkeypatched. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import CaseCtrl from "../src/controllers/case.controller";
import CaseAccess from "../src/utils/case-access";
import prisma from "../src/lib/prisma";
import VideoAnalysisRepo from "../src/repositories/video-analysis.repository";
import VideoAnalysisSvc from "../src/services/video-analysis.service";
import SecurityAuditSvc from "../src/services/security-audit.service";

describe("POST /my-cases/:caseId/documents/:documentId/video-analysis/retry", () => {
  let restore: (() => void)[];
  let job: Record<string, any> | null;
  let redriven: string[];
  let audited: any[];

  function patch(target: object, key: string, value: unknown) {
    const original = (target as any)[key];
    (target as any)[key] = value;
    restore.push(() => ((target as any)[key] = original));
  }

  function response() {
    const res: any = { statusCode: 0, body: undefined };
    res.status = (code: number) => ((res.statusCode = code), res);
    res.json = (body: unknown) => ((res.body = body), res);
    return res;
  }

  const req = { params: { caseId: "case-1", documentId: "doc-1" }, user: { userId: "user-1" } } as any;

  beforeEach(() => {
    restore = [];
    job = { id: "job-1", documentId: "doc-1", status: "DEAD_LETTER" };
    redriven = [];
    audited = [];
    patch(CaseAccess, "assertCanContribute", async () => ({ id: "case-1" }));
    patch(prisma.document, "findFirst", async () => ({ id: "doc-1" }));
    patch(VideoAnalysisRepo, "findByDocument", async () => (job ? { ...job } : null));
    patch(VideoAnalysisSvc, "redrive", async (id: string) => {
      redriven.push(id);
      job = { ...job, status: "PENDING" };
      return job;
    });
    patch(VideoAnalysisSvc, "statusForDocument", async () => ({ documentId: "doc-1", status: job?.status, failed: job?.status === "DEAD_LETTER" }));
    patch(SecurityAuditSvc, "record", async (row: unknown) => void audited.push(row));
  });

  afterEach(() => restore.reverse().forEach((fn) => fn()));

  it("re-drives a failed analysis, records who pressed it and answers with the new status", async () => {
    const res = response();
    await CaseCtrl.retryVideoAnalysis(req, res);
    expect(res.statusCode).to.equal(200);
    expect(res.body).to.include({ status: "PENDING", failed: false });
    expect(redriven).to.deep.equal(["job-1"]);
    expect(audited[0]).to.include({ action: "case.video_analysis.retried", actorId: "user-1", targetId: "doc-1" });
  });

  it("refuses a job that hasn't failed with 409 and re-drives nothing", async () => {
    job = { ...job, status: "RUNNING" };
    let error: any;
    await CaseCtrl.retryVideoAnalysis(req, response()).catch((err) => (error = err));
    expect(error?.statusCode).to.equal(409);
    expect(redriven).to.deep.equal([]);
  });

  it("answers 404 for a document with no video analysis", async () => {
    job = null;
    let error: any;
    await CaseCtrl.retryVideoAnalysis(req, response()).catch((err) => (error = err));
    expect(error?.statusCode).to.equal(404);
  });

  it("refuses someone who can't add to the case before reading the job", async () => {
    patch(CaseAccess, "assertCanContribute", async () => {
      throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
    });
    let error: any;
    await CaseCtrl.retryVideoAnalysis(req, response()).catch((err) => (error = err));
    expect(error?.statusCode).to.equal(403);
    expect(redriven).to.deep.equal([]);
  });
});
