import Joi from "joi";
import HttpError from "./http-error";

const connections = ["general", "private", "unclear", "personal", "current", "separate"] as const;
type Connection = (typeof connections)[number];
export type Filing = "general" | "declined" | "candidate" | "current" | "new" | "pending";

export function chooseFiling(caseId: string | null, connection: Connection): Filing {
  if (connection === "private") return "declined";
  if (connection === "general") return "general";
  if (!caseId) return connection === "personal" ? "new" : "candidate";
  if (connection === "separate" || connection === "unclear" || connection === "personal") return "pending";
  return "current";
}

export interface ConversationProposal {
  reply: string;
  connection: Connection;
  suggestions: string[];
  draft: string | null;
  relatedTurnIds: string[];
  edits: unknown[];
}

const proposal = Joi.object({
  reply: Joi.string().trim().min(1).max(32000).required(),
  connection: Joi.string()
    .valid(...connections)
    .required(),
  suggestions: Joi.array().items(Joi.string().trim().max(220)).max(4).default([]),
  draft: Joi.string().max(64000).allow(null).default(null),
  relatedTurnIds: Joi.array().items(Joi.string().uuid()).max(50).unique().default([]),
  edits: Joi.array().max(8).default([]),
});

export function readConversationProposal(raw: string): ConversationProposal {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, ""));
  } catch {
    /* Return the same recoverable error as invalid fields. */
  }
  const result = proposal.validate(decoded, { convert: true });
  if (!decoded || result.error)
    throw new HttpError("The reply could not be read. Please try again.", 502, "INTAKE_TURN_INVALID");
  return result.value;
}
