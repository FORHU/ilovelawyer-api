import Joi from "joi";
import { isConversationControl } from "./intake-reply-choices";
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

export function withoutSuggestedReplies(text: string, earlierSuggestions: ReadonlySet<string>): string {
  // Concrete answer choices can carry the client's answer. Only offered controls and historical
  // help questions are excluded. A client can append their own evidence in the same message.
  const controls = [...earlierSuggestions].filter(label => isConversationControl(label) || /[?？]$/u.test(label))
    .sort((a, b) => b.length - a.length);
  if (!controls.length) return text;
  const sentences = text.split(/(?<=[.!?。！？])(?=\s)|(?<=[\r\n])/u);
  return sentences.map(sentence => {
    const start = sentence.trimStart();
    const label = controls.find(value => start.startsWith(value) && /^(?:$|[\s.!。！])/u.test(start.slice(value.length)));
    return label ? start.slice(label.length).replace(/^[.!。！](?=\s|$)/u, "") : sentence;
  }).join("").trim();
}

const proposal = Joi.object({
  reply: Joi.string().trim().min(1).max(32000).required(),
  connection: Joi.string()
    .valid(...connections)
    .required(),
  suggestions: Joi.array().items(Joi.string().trim().max(220)).max(4).default([]),
  draft: Joi.string().max(64000).allow(null).default(null),
  relatedTurnIds: Joi.array().items(Joi.string().uuid()).max(50).unique().default([]),
  edits: Joi.array().max(32).default([]),
});

/** Some providers emit raw newlines in prose. Recover those string characters only. */
export function parseConversationJson(raw: string) {
  const source = raw.trim().replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/gi, "");
  try {
    return JSON.parse(source);
  } catch (error) {
    let quoted = false;
    let escaped = false;
    let clean = "";
    for (const char of source) {
      if (quoted && char.charCodeAt(0) < 32) {
        if (escaped) throw error;
        clean += "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
        continue;
      }
      clean += char;
      if (escaped) escaped = false;
      else if (quoted && char === "\\") escaped = true;
      else if (char === '"') quoted = !quoted;
    }
    if (clean === source) throw error;
    return JSON.parse(clean);
  }
}

export function readConversationProposal(raw: string): ConversationProposal {
  let decoded: unknown;
  try {
    decoded = parseConversationJson(raw);
  } catch {
    /* Return the same recoverable error as invalid fields. */
  }
  const source = decoded && typeof decoded === "object" && !Array.isArray(decoded) ? decoded as Record<string, unknown> : {};
  const draft = source.draft ?? source.editableDraft;
  const result = proposal.validate({
    reply: source.reply, connection: source.connection,
    suggestions: Array.isArray(source.suggestions) ? source.suggestions.filter(s => typeof s === "string" && s.trim() && s.length <= 220).slice(0,4) : [],
    draft: typeof draft === "string" && draft.length <= 64000 ? draft : null,
    relatedTurnIds: Array.isArray(source.relatedTurnIds) ? [...new Set(source.relatedTurnIds.filter(s => typeof s === "string" && !Joi.string().uuid().validate(s).error))].slice(0,50) : [],
    edits: Array.isArray(source.edits) ? source.edits.slice(0,32) : [],
  }, { convert: false });
  if (!decoded || result.error)
    throw new HttpError("The reply could not be read. Please try again.", 502, "INTAKE_TURN_INVALID");
  return result.value;
}
