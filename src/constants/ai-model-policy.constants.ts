/**
 * The Korean client model boundary is a product and privacy rule, not an Admin preference.
 * `auto` is included because it can serve client-app traffic whose site is not otherwise
 * available on a persona-routing override.
 */
const KR_CLIENT_PERSONAS = new Set(["intake_kr", "auto"]);

export function isDeepSeekModel(model: string | null | undefined): boolean {
  return !!model && model.trim().toLowerCase().startsWith("deepseek-");
}

export function isKoreanClientPersona(persona: string): boolean {
  return KR_CLIENT_PERSONAS.has(persona);
}

export function assertModelAllowedForPersona(persona: string, model: string | null | undefined): void {
  if (isKoreanClientPersona(persona) && isDeepSeekModel(model)) {
    throw new KoreanClientDeepSeekBlockedError(persona);
  }
}

export class KoreanClientDeepSeekBlockedError extends Error {
  constructor(persona: string) {
    super(`"${persona}" cannot use a DeepSeek model because Korean client traffic is never sent to DeepSeek.`);
    this.name = "KoreanClientDeepSeekBlockedError";
  }
}
