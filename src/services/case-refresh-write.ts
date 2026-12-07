import { AsyncLocalStorage } from "node:async_hooks";
import AiGenerationJobRepo from "../repositories/ai-generation-job.repository";
import DocumentRepo from "../repositories/document.repository";
import { refreshCorpus } from "../utils/case-refresh-progress";
import HttpError from "../utils/http-error";

interface RefreshInputs {
  caseId: string;
  workerId: string;
  corpus: ReturnType<typeof refreshCorpus>;
}

export const caseRefreshInputs = new AsyncLocalStorage<RefreshInputs>();

/** A generator shares its normal write paths with standalone runs. Check the refresh's lease
 * and corpus immediately before replacing saved output when called from the refresh. */
export async function assertCaseRefreshCurrent(caseId: string) {
  const inputs = caseRefreshInputs.getStore();
  if (inputs?.caseId !== caseId) return;
  const [job, documents] = await Promise.all([
    AiGenerationJobRepo.findBySubjectAndKind(caseId, "caseRefresh"),
    DocumentRepo.listAllByCase(caseId),
  ]);
  const live = refreshCorpus(documents);
  if (job?.status !== "IN_PROGRESS" || job.refreshWorkerId !== inputs.workerId ||
      live.key !== inputs.corpus.key || live.mapKey !== inputs.corpus.mapKey) {
    throw new HttpError("The input for this case refresh changed.", 409, "CASE_REFRESH_SUPERSEDED");
  }
}
