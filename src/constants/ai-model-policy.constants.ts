export function isDeepSeekModel(model: string | null | undefined): boolean {
  return typeof model === "string" && /(?:^|[/:])deepseek(?:[-/:.]|$)/i.test(model.trim());
}

/** Preserve the shared auto guard in addition to the tenant-wide KR restriction. */
export function blocksDeepSeek(persona: string, tenant?: string): boolean {
  return tenant === "KR" || persona === "intake_kr" || persona === "legal_kr" || persona === "auto";
}

export function assertModelAllowedForPersona(persona: string, model: string | null | undefined, tenant?: string): void {
  if (blocksDeepSeek(persona, tenant) && isDeepSeekModel(model)) {
    throw new KoreanClientDeepSeekBlockedError(persona);
  }
}

export class KoreanClientDeepSeekBlockedError extends Error {
  constructor(persona: string) {
    super(`"${persona}" cannot use DeepSeek on a route that serves the KR tenant.`);
    this.name = "KoreanClientDeepSeekBlockedError";
  }
}
