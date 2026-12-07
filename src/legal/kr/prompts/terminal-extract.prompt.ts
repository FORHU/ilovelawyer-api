import { renderClaimExtractBody, ClaimExtractPromptData } from "../../../constants/claim-extract.constants";
import { buildCrossExaminationPromptBody, CrossExamPromptInput } from "../../../constants/cross-examination.constants";
import { renderDamagesExtractBody, DamagesExtractPromptData } from "../../../constants/damages-extract.constants";
import { renderWitnessExtractBody, WitnessExtractPromptData } from "../../../constants/witness-extract.constants";
import { renderWitnessScoringBody, WitnessScoringPromptData } from "../../../constants/witness-scoring.constants";
import { krAnalysisOutputLanguage } from "./output-language";

export function buildKRClaimExtractPrompt(data: ClaimExtractPromptData, language?: string): string {
  return `Identify pleaded claims and counterclaims in this South Korean case, ${data.caseName}. Preserve the pleaded legal basis as written.
${krAnalysisOutputLanguage(language)}

${renderClaimExtractBody(data)}`;
}

export function buildKRCrossExaminationPrompt(
  data: CrossExamPromptInput,
  _ukJurisdiction?: string | null,
  language?: string,
): string {
  return `${buildCrossExaminationPromptBody(data, "this South Korean")}
${krAnalysisOutputLanguage(language)}`;
}

export function buildKRDamagesExtractPrompt(data: DamagesExtractPromptData, language?: string): string {
  const scope = data.criminal
    ? "Include only monetary relief or other orders actually sought in this criminal proceeding. Exclude relief sought in separate proceedings."
    : "Identify monetary relief and other orders sought in this proceeding. Keep each head grounded in the record.";
  return `Identify damages and other remedies sought in the South Korean case ${data.caseName}. ${scope} Use the currency in the record without conversion. The examples below describe output shape. Apply South Korean terminology and do not import foreign remedies.
${krAnalysisOutputLanguage(language)}

${renderDamagesExtractBody(data)}`;
}

export function buildKRWitnessExtractPrompt(data: WitnessExtractPromptData, language?: string): string {
  return `Identify potential fact witnesses for South Korean litigation counsel in ${data.caseName}. Distinguish testimony or first-hand knowledge from names that merely occur in correspondence or on forms.
${krAnalysisOutputLanguage(language)}

${renderWitnessExtractBody(data)}`;
}

export function buildKRWitnessScoringPrompt(data: WitnessScoringPromptData, language?: string): string {
  return `Assess the evidentiary support for witnesses in the South Korean case ${data.caseName}. Explain corroboration, inconsistencies, and limits on first-hand knowledge using the record. Do not decide admissibility or invent legal rules.
${krAnalysisOutputLanguage(language)}

${renderWitnessScoringBody(data)}`;
}
