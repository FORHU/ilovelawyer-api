import { TenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";
import {
  buildRedTeamPrompt,
  buildWitnessScoringPrompt,
  buildWitnessExtractPrompt,
  buildDamagesExtractPrompt,
  buildClaimExtractPrompt,
  buildCaseFindingPrompt,
  buildCaseOutlookPrompt,
  buildCaseReconstructionPrompt,
  buildCaseStrategyPrompt,
  PH_SOURCE_ANALYSIS_PROMPT,
  buildPHChatTitlePrompt,
  buildMindMapExpandPrompt,
  buildMindMapDocumentsPrompt,
  buildMissingEvidencePrompt,
  buildCrossExaminationPrompt,
} from "./ph/prompts";
import {
  buildUKRedTeamPrompt,
  buildUKWitnessScoringPrompt,
  buildUKWitnessExtractPrompt,
  buildUKDamagesExtractPrompt,
  buildUKClaimExtractPrompt,
  buildUKCaseFindingPrompt,
  buildUKCaseOutlookPrompt,
  buildUKCaseReconstructionPrompt,
  buildUKCaseStrategyPrompt,
  UK_SOURCE_ANALYSIS_PROMPT,
  buildUKChatTitlePrompt,
  buildUKMindMapExpandPrompt,
  buildUKMindMapDocumentsPrompt,
  buildUKMissingEvidencePrompt,
  buildUKCrossExaminationPrompt,
} from "./uk/prompts";
import {
  buildKRChatTitlePrompt,
  buildKRRedTeamPrompt,
  buildKRMissingEvidencePrompt,
  buildKRCrossExaminationPrompt,
  buildKRWitnessScoringPrompt,
  buildKRWitnessExtractPrompt,
  buildKRDamagesExtractPrompt,
  buildKRClaimExtractPrompt,
  buildKRCaseFindingPrompt,
  buildKRCaseOutlookPrompt,
  buildKRCaseReconstructionPrompt,
  buildKRCaseStrategyPrompt,
  buildKRMindMapExpandPrompt,
  buildKRMindMapDocumentsPrompt,
  KR_SOURCE_ANALYSIS_PROMPT,
} from "./kr/prompts";

/** Every getter below selects strictly by tenantCode — never by client input — and throws
 * rather than falling back to another tenantCode's prompt when unmapped. */

export function getRedTeamPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildRedTeamPrompt;
    case "UK":
      return buildUKRedTeamPrompt;
    case "KR":
      return buildKRRedTeamPrompt;
    default:
      throw new HttpError(`No red-team prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getMissingEvidencePromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildMissingEvidencePrompt;
    case "UK":
      return buildUKMissingEvidencePrompt;
    case "KR":
      return buildKRMissingEvidencePrompt;
    default:
      throw new HttpError(`No missing-evidence prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getCrossExaminationPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildCrossExaminationPrompt;
    case "UK":
      return buildUKCrossExaminationPrompt;
    case "KR":
      return buildKRCrossExaminationPrompt;
    default:
      throw new HttpError(`No cross-examination prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getWitnessScoringPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildWitnessScoringPrompt;
    case "UK":
      return buildUKWitnessScoringPrompt;
    case "KR":
      return buildKRWitnessScoringPrompt;
    default:
      throw new HttpError(`No witness-scoring prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getWitnessExtractPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildWitnessExtractPrompt;
    case "UK":
      return buildUKWitnessExtractPrompt;
    case "KR":
      return buildKRWitnessExtractPrompt;
    default:
      throw new HttpError(`No witness-extract prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getDamagesExtractPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildDamagesExtractPrompt;
    case "UK":
      return buildUKDamagesExtractPrompt;
    case "KR":
      return buildKRDamagesExtractPrompt;
    default:
      throw new HttpError(`No damages-extract prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getClaimExtractPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildClaimExtractPrompt;
    case "UK":
      return buildUKClaimExtractPrompt;
    case "KR":
      return buildKRClaimExtractPrompt;
    default:
      throw new HttpError(`No claim-extract prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getCaseFindingPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildCaseFindingPrompt;
    case "UK":
      return buildUKCaseFindingPrompt;
    case "KR":
      return buildKRCaseFindingPrompt;
    default:
      throw new HttpError(`No case-finding prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getCaseOutlookPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildCaseOutlookPrompt;
    case "UK":
      return buildUKCaseOutlookPrompt;
    case "KR":
      return buildKRCaseOutlookPrompt;
    default:
      throw new HttpError(`No case-outlook prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getCaseReconstructionPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildCaseReconstructionPrompt;
    case "UK":
      return buildUKCaseReconstructionPrompt;
    case "KR":
      return buildKRCaseReconstructionPrompt;
    default:
      throw new HttpError(`No case-reconstruction prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getCaseStrategyPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildCaseStrategyPrompt;
    case "UK":
      return buildUKCaseStrategyPrompt;
    case "KR":
      return buildKRCaseStrategyPrompt;
    default:
      throw new HttpError(`No case-strategy prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getSourceAnalysisPromptTemplate(tenantCode: TenantCode): string {
  switch (tenantCode) {
    case "PH":
      return PH_SOURCE_ANALYSIS_PROMPT;
    case "UK":
      return UK_SOURCE_ANALYSIS_PROMPT;
    case "KR":
      return KR_SOURCE_ANALYSIS_PROMPT;
    default:
      throw new HttpError(`No source-analysis prompt configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getChatTitlePromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildPHChatTitlePrompt;
    case "UK":
      return buildUKChatTitlePrompt;
    case "KR":
      return buildKRChatTitlePrompt;
    default:
      throw new HttpError(`No chat-title prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getMindMapExpandPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildMindMapExpandPrompt;
    case "UK":
      return buildUKMindMapExpandPrompt;
    case "KR":
      return buildKRMindMapExpandPrompt;
    default:
      throw new HttpError(`No mind-map-expand prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}

export function getMindMapDocumentsPromptBuilder(tenantCode: TenantCode) {
  switch (tenantCode) {
    case "PH":
      return buildMindMapDocumentsPrompt;
    case "UK":
      return buildUKMindMapDocumentsPrompt;
    case "KR":
      return buildKRMindMapDocumentsPrompt;
    default:
      throw new HttpError(`No mind-map-documents prompt builder configured for tenantCode: ${tenantCode}`, 501);
  }
}
