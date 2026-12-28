import Joi from "joi";

/** The LlmUsage features graphify's LLM calls (OpenAI, or its Bedrock backup) are recorded under: reading documents, naming groups. */
export const GRAPHIFY_USAGE_FEATURES = { entities: "graphifyEntities", clusters: "graphifyClusters" } as const;

// One backfill batch reports a whole case at once (up to 20,000 calls), so the limits are wide; the
// LlmUsage token columns are 32-bit ints.
const tokens = Joi.number().integer().min(0).max(1_000_000_000);
const callbackSchema = Joi.object({
  type: Joi.string().valid("graph.updated").required(),
  caseId: Joi.string().max(64).required(),
  documentId: Joi.string().max(64),
  /** The LLM's tokens for this document's entity extraction (Phase 2), or for a case's groups or backfill batch, summed over its calls. */
  usage: Joi.object({
    /** OpenAI's model name, or "bedrock/<profile id>" for graphify's Bedrock backup. */
    model: Joi.string().max(100).required(),
    calls: Joi.number().integer().min(1).max(100_000).required(),
    inputTokens: tokens.required(),
    outputTokens: tokens.required(),
    cachedInputTokens: tokens.default(0),
    /** entities: reading a document; clusters: naming the case's groups after a rebuild. */
    purpose: Joi.string().valid("entities", "clusters").default("entities"),
    /** Spent through the OpenAI Batch API (graphify's backfill), billed at half price. */
    batch: Joi.boolean().default(false),
  }).unknown(true),
  /** graphify's id for this usage report (its UsageReport.id), the same every time it resends the report. */
  usageId: Joi.string().max(64).pattern(/^[A-Za-z0-9-]+$/),
  /** The case's tenant code (Tenant.code), when graphify knows it. */
  tenantCode: Joi.string().max(32),
}).unknown(true);

export interface GraphifyCallback {
  type: "graph.updated";
  caseId: string;
  documentId?: string;
  usage?: {
    model: string;
    calls: number;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    purpose: "entities" | "clusters";
    batch: boolean;
  };
  /** Sent with `usage` by graphify versions that keep a report until the API has it and resend it on failure.
   * Older versions send neither. */
  usageId?: string;
  tenantCode?: string;
}

/** The body of graphify's signed callback, or null when it isn't JSON or isn't a graph.updated callback. */
export function parseGraphifyCallback(rawBody: string): GraphifyCallback | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const { error, value } = callbackSchema.validate(json);
  return error ? null : (value as GraphifyCallback);
}
