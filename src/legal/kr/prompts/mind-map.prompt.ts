import { mindMapDocumentsPromptBody, MindMapDocumentsPromptData } from "../../../constants/mind-map-documents.constants";
import { mindMapExpandPromptBody, MindMapExpandPromptData } from "../../../constants/mind-map-expand.constants";
import { krAnalysisLanguageName, krAnalysisOutputLanguage } from "./output-language";

export function buildKRMindMapDocumentsPrompt(data: MindMapDocumentsPromptData): string {
  return `[legal ai]

## ROLE
Assist South Korean litigation counsel by mapping the case record. Keep documented facts, disputed points and investigatory steps distinct.
${krAnalysisOutputLanguage(data.language)}

${mindMapDocumentsPromptBody({ ...data, language: krAnalysisLanguageName(data.language) })}`;
}

export function buildKRMindMapExpandPrompt(data: MindMapExpandPromptData, language?: string): string {
  return `[legal ai]

## ROLE
Assist South Korean litigation counsel by expanding a branch of the case map from its relevant record.

${mindMapExpandPromptBody(data, krAnalysisOutputLanguage(language))}`;
}
