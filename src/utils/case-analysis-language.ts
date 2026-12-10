import CaseRepo from "../repositories/case.repository";
import type { TenantCode } from "../types/tenant-code";
import { krAnalysisLocale } from "../legal/kr/prompts/output-language";

/** Call after the case scope and tenant have been established server-side. */
export async function krCaseAnalysisLanguage(caseId: string, tenantCode: TenantCode): Promise<"ko" | "en" | undefined> {
  if (tenantCode === "KR") return krAnalysisLocale((await CaseRepo.findLanguage(caseId))?.language);
}

/** Case.language to stamp on a brand-new case, by the creating workspace's tenant. Only KR needs
 * one: the column's own "en" default is otherwise correct for every other tenant, and krAnalysisLocale
 * would otherwise read that default "en" as an explicit choice of English rather than "unset". */
export function defaultCaseLanguage(tenantCode: TenantCode): string | undefined {
  return tenantCode === "KR" ? "ko" : undefined;
}
