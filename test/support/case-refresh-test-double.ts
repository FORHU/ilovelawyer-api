import AiGenerationJobRepo from "../../src/repositories/ai-generation-job.repository";
import CaseRepo from "../../src/repositories/case.repository";
import AiGenerationLockSvc from "../../src/services/ai-generation-lock.service";
import CaseAccess from "../../src/utils/case-access";

export function stubCaseRefreshPersistence() {
  const originals: [object, string, unknown][] = [];
  const stub = (target: object, key: string, value: unknown) => {
    originals.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  };
  let workerId: string;
  let clock = Date.now();
  stub(AiGenerationLockSvc, "getStatus", async () => ({ status: "IN_PROGRESS", startedAt: new Date(clock++), heartbeatAt: null }));
  stub(AiGenerationJobRepo, "claimRefresh", async (_caseId: string, id: string) => (workerId = id, true));
  stub(AiGenerationJobRepo, "findBySubjectAndKind", async () => ({ status: "IN_PROGRESS", refreshWorkerId: workerId }));
  stub(AiGenerationJobRepo, "saveRefreshProgress", async () => true);
  stub(AiGenerationJobRepo, "completeRefresh", async () => true);
  stub(CaseRepo, "getReadySetFingerprint", async () => null);
  stub(CaseAccess, "assertCanEdit", async () => {});
  return () => {
    for (const [target, key, previous] of originals.reverse()) (target as any)[key] = previous;
  };
}
