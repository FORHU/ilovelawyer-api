/** Event types chat-wonder's scoped trace stream may carry for a customer. Mirrors its own
 * allowlist (_USER_TRACE_TYPES in the_server.py) on purpose: this side re-checks, so an older or
 * misconfigured chat-wonder that streams something more can never reach the log. */
export const USER_TRACE_TYPES: ReadonlySet<string> = new Set([
  "request",
  "cognition",
  "action",
  "retrieval",
  "control",
  "memory",
]);

/** Longest summary stored. Chat-wonder's summaries run to a few paragraphs at most; this only
 * bounds a runaway one. */
export const MAX_TRACE_SUMMARY_CHARS = 4000;

/** The languages chat-wonder writes a summary in (its trace_locale.py). */
const SUMMARY_LANGUAGES = ["en", "ko", "tl"] as const;

/** Incremental parser for a `text/event-stream` body. Network chunks do not respect event
 * boundaries, so a half-received event is held until the rest arrives. Only `data:` fields are
 * kept (chat-wonder sends nothing else); one event's several data lines join with "\n". */
export class SseParser {
  private buffer = "";

  /** Feeds one chunk, returns the payload of each event it completed. */
  feed(chunk: string): string[] {
    this.buffer += chunk.replace(/\r\n?/g, "\n");
    const payloads: string[] = [];
    let boundary = this.buffer.indexOf("\n\n");
    while (boundary !== -1) {
      const block = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary + 2);
      const data = block
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) payloads.push(data);
      boundary = this.buffer.indexOf("\n\n");
    }
    return payloads;
  }
}

export interface ParsedTraceEvent {
  type: string;
  summary: string;
  /** The language chat-wonder wrote `summary` in, when it said so. */
  summaryLanguage?: "en" | "ko" | "tl";
  /** The English line it was translated from. */
  translations?: { en: string };
  createdAt: Date;
}

export type ParsedStreamPayload = { kind: "connected" } | { kind: "event"; event: ParsedTraceEvent } | { kind: "ignore" };

/** Classifies one SSE payload from the scoped stream. An event is kept only when it is stamped
 * with exactly this turn's id: sessions are shared between collaborators, so an event for another
 * turn on the same session (or from a chat-wonder build that does not stamp turns) is not ours to
 * attribute to this user, and is dropped rather than guessed at. */
export function parseStreamPayload(raw: string, turnId: string): ParsedStreamPayload {
  let payload: any;
  try {
    payload = JSON.parse(raw);
  } catch {
    return { kind: "ignore" };
  }
  if (!payload || typeof payload !== "object") return { kind: "ignore" };
  if (payload.type === "connected") return { kind: "connected" };
  if (payload.turn_id !== turnId) return { kind: "ignore" };
  if (typeof payload.type !== "string" || !USER_TRACE_TYPES.has(payload.type)) return { kind: "ignore" };
  const summary = typeof payload.summary === "string" ? payload.summary.trim() : "";
  if (!summary) return { kind: "ignore" };
  const ts = typeof payload.ts === "number" && Number.isFinite(payload.ts) ? new Date(payload.ts * 1000) : new Date();
  const language = SUMMARY_LANGUAGES.find((code) => code === payload.summary_language);
  const english = typeof payload.summary_en === "string" ? payload.summary_en.trim() : "";
  return {
    kind: "event",
    event: {
      type: payload.type,
      summary: summary.slice(0, MAX_TRACE_SUMMARY_CHARS),
      ...(language && { summaryLanguage: language }),
      ...(language && language !== "en" && english && { translations: { en: english.slice(0, MAX_TRACE_SUMMARY_CHARS) } }),
      createdAt: ts,
    },
  };
}

const PROMPT_TITLE_MAX_CHARS = 80;

/** One-line label for a turn in the pane's pager: the question the user asked, flattened and cut.
 * Falls back to a numbered label, in the app's language, when the message is gone or blank. */
export function promptTitle(content: string | undefined | null, turnNumber: number, language: "en" | "ko" = "en"): string {
  const flat = (content ?? "")
    .replace(/[#*_`>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!flat) return `${language === "ko" ? "질문" : "Turn"} ${turnNumber}`;
  return flat.length > PROMPT_TITLE_MAX_CHARS ? `${flat.slice(0, PROMPT_TITLE_MAX_CHARS - 1).trimEnd()}…` : flat;
}

/** The trace entry type for the closing "why this answer" explanation. Not something chat-wonder's
 * trace stream sends: ilovelawyer-api writes it, last, from the reasoning explanation the turn
 * returned (the same text the chat shows as "How I got this"). */
export const EXPLANATION_TYPE = "explanation";

/** The line above a closing entry's sources. Stored in English and shown in the app's language. */
export const SOURCES_LABEL = { en: "Sources behind it:", ko: "근거 자료:" } as const;

/** The text of a run's closing entry: the plain-language "why this answer", then the sources behind
 * it with why each was cited. Null when the turn returned no explanation (chat-wonder makes none
 * when the AI used no tools or sources). Already customer-facing — it is shown to the user in chat. */
export function explanationSummary(
  reasoning: { reasoning?: string; citation_reasons?: { title?: string; why_cited?: string }[] } | null | undefined,
): string | null {
  const why = reasoning?.reasoning?.trim();
  if (!why) return null;
  const sources = (reasoning?.citation_reasons ?? [])
    .filter((c) => c.title?.trim() && c.why_cited?.trim())
    .map((c) => `• ${c.title!.trim()} — ${c.why_cited!.trim()}`);
  const body = sources.length > 0 ? `${why}\n\n${SOURCES_LABEL.en}\n${sources.join("\n")}` : why;
  return body.slice(0, MAX_TRACE_SUMMARY_CHARS);
}
