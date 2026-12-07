import { buildMissingEvidencePromptBody, MissingEvidencePromptClaim } from "../../../constants/missing-evidence.constants";
import { krAnalysisOutputLanguage } from "./output-language";

export function buildKRMissingEvidencePrompt(
  docs: { id: string; name: string }[],
  claims: MissingEvidencePromptClaim[],
  _ukJurisdiction?: string | null,
  language?: string,
): string {
  return `${buildMissingEvidencePromptBody(docs, claims, "this South Korean")}
${krAnalysisOutputLanguage(language)}`;
}
