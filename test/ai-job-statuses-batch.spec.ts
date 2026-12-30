/** GET /my-cases/:caseId/ai-jobs?kinds=… reads several kinds with one access check and one query —
 * the Legal Terminal asks for about 22 kinds on open. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import CaseAccess from "../src/utils/case-access";

describe("AiGenerationLockSvc.getStatusesForCase", () => {
  const originals = {
    access: CaseAccess.loadAccessibleCase,
    list: AiGenerationJobRepo.listBySubjectAndKinds,
    findOne: AiGenerationJobRepo.findBySubjectAndKind,
  };
  let accessChecks: number;
  let listed: any[];
  let rows: any[];

  beforeEach(() => {
    accessChecks = 0;
    listed = [];
    (CaseAccess as any).loadAccessibleCase = async () => void accessChecks++;
    (AiGenerationJobRepo as any).listBySubjectAndKinds = async (subjectId: string, kinds: string[]) => (listed.push([subjectId, kinds]), rows);
    (AiGenerationJobRepo as any).findBySubjectAndKind = async () => {
      throw new Error("no per-kind read expected");
    };
  });

  afterEach(() => {
    (CaseAccess as any).loadAccessibleCase = originals.access;
    (AiGenerationJobRepo as any).listBySubjectAndKinds = originals.list;
    (AiGenerationJobRepo as any).findBySubjectAndKind = originals.findOne;
  });

  it("checks access once and reads every kind in one query, leaving kinds that never ran out", async () => {
    const now = new Date();
    rows = [
      { subjectId: "c1", kind: "caseRefresh", status: "DONE", startedAt: now, finishedAt: now, updatedAt: now },
      { subjectId: "c1", kind: "redTeam", status: "FAILED", startedAt: now, finishedAt: now, updatedAt: now },
    ];
    const statuses = await AiGenerationLockSvc.getStatusesForCase("c1", "u1", ["caseRefresh", "redTeam", "caseMindMap"]);
    expect(accessChecks).to.equal(1);
    expect(listed).to.deep.equal([["c1", ["caseRefresh", "redTeam", "caseMindMap"]]]);
    expect(Object.keys(statuses)).to.have.members(["caseRefresh", "redTeam"]);
    expect(statuses.caseMindMap).to.equal(undefined);
  });
});
