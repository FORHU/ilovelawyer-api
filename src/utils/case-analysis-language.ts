import CaseRepo from "../repositories/case.repository";
import type { TenantCode } from "../types/tenant-code";
import { krAnalysisLocale } from "../legal/kr/prompts/output-language";

/** Call after the case scope and tenant have been established server-side. */
export async function krCaseAnalysisLanguage(caseId: string, tenantCode: TenantCode): Promise<"ko" | "en" | undefined> {
  if (tenantCode === "KR") return krAnalysisLocale((await CaseRepo.findLanguage(caseId))?.language);
}
