export function isDeepSeekModel(model: string | null | undefined): boolean {
  return typeof model === "string" && /(?:^|[/:])deepseek(?:[-/:.]|$)/i.test(model.trim());
}

export function blocksDeepSeek(persona: string, tenant?: string): boolean {
  return tenant === "KR" || tenant === "UK" || persona === "intake_kr" || persona === "legal_kr";
}

export function assertModelAllowedForPersona(persona: string, model: string | null | undefined, tenant?: string): void {
  if (blocksDeepSeek(persona, tenant) && isDeepSeekModel(model)) {
    throw new DeepSeekBlockedError(persona);
  }
}

export class DeepSeekBlockedError extends Error {
  constructor(persona: string) {
    super(`"${persona}" cannot use DeepSeek on a route that serves the KR or UK tenant.`);
    this.name = "DeepSeekBlockedError";
  }
}
