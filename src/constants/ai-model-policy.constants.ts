export function isDeepSeekModel(model: string | null | undefined): boolean {
  return typeof model === "string" && /(?:^|[/:])deepseek(?:[-/:.]|$)/i.test(model.trim());
}

/** The prefix chat-wonder-v2-api puts on a model Amazon Bedrock served (bedrock_fallback.py's
 * MODEL_PREFIX): its Bedrock backup for when OpenAI is out of credits reports e.g.
 * "bedrock/global.openai.gpt-6.2-astra". */
export const BEDROCK_MODEL_PREFIX = "bedrock/";

/** Whether a reported model name is one Amazon Bedrock served. */
export function isBedrockModel(model: string | null | undefined): boolean {
  return !!model && model.trim().toLowerCase().startsWith(BEDROCK_MODEL_PREFIX);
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
