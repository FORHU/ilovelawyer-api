export function krAnalysisLocale(language: string | null | undefined): "ko" | "en" {
  switch (language?.trim().toLowerCase().split(/[-_]/)[0]) {
    case "en":
    case "english":
      return "en";
    default:
      return "ko";
  }
}

export function krAnalysisLanguageName(language: string | null | undefined): string {
  return krAnalysisLocale(language) === "en" ? "English" : "Korean";
}

export function krAnalysisOutputLanguage(language: string | null | undefined): string {
  return `Write generated prose in ${krAnalysisLanguageName(language)}. Keep output tags, JSON keys, enum values, source IDs, and document names unchanged. Copy source quotations verbatim in their original language.`;
}
