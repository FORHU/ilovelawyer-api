import { LANGUAGE_NAME, fitsLanguage, type PlanLanguage } from "./client-questions-plan";

/** The AI's question about a file the client is adding (B4): what it asks, the answers to tap, the
 * one the client picked, and a line on what the file appears to be. */
export interface EvidenceQuestion {
  text: string;
  answers: string[];
  answer?: string | null;
  description?: string | null;
}

export const QUESTION_MAX_CHARS = 140;
export const ANSWER_MAX_CHARS = 40;
export const DESCRIPTION_MAX_CHARS = 200;
/** How much of the file, and of the story, the prompt is given. */
export const QUESTION_CONTENT_MAX_CHARS = 3000;
export const QUESTION_STORY_MAX_CHARS = 1500;

/** The prompt for one waiting file. `content` is what could be read from it, already cut short. */
export function buildQuestionPrompt(input: { name: string; kind: string; content: string; story: string; language: PlanLanguage }): string {
  const language = LANGUAGE_NAME[input.language];
  return `A client is adding a file to their legal case. Ask them one short question about it that would help their lawyer understand it, with two or three short answers they can tap.

Their story: ${input.story || "(none)"}

The file: ${input.name} (${input.kind})
What it says:
${input.content || "(nothing could be read from it)"}

The question: in ${language} only, ${QUESTION_MAX_CHARS} characters at most, in plain everyday words, about something the file alone doesn't settle that matters to their story: who it is from or shows, when it happened, or what it is evidence of. Never a legal question, and never ask them to judge their own case.
The answers: two or three, in ${language} only, each ${ANSWER_MAX_CHARS} characters at most, different from each other, each one a real answer the client could pick. No "Other" or "I don't know": they can always write their own note.
Also give "description": one short sentence, ${DESCRIPTION_MAX_CHARS} characters at most, in ${language} only, saying what the file appears to be from what could be read, with no legal terms or conclusions. Give an empty description when nothing could be read.

Reply with only this JSON and nothing else:
{"question": "", "answers": ["", ""], "description": ""}`;
}

const clean = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

/** The question in the AI's reply, or null when it has none fit to show: no JSON, no question,
 * fewer than two usable answers, too long, or in another language than the case's. Answers past
 * the third, repeats and ones too long are dropped; a description that doesn't fit is left out. */
export function readQuestionReply(reply: string, language: PlanLanguage): EvidenceQuestion | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
  const text = clean(parsed.question);
  if (!text || text.length > QUESTION_MAX_CHARS || !fitsLanguage(text, language)) return null;
  const answers: string[] = [];
  for (const raw of Array.isArray(parsed.answers) ? parsed.answers : []) {
    const answer = clean(raw);
    if (!answer || answer.length > ANSWER_MAX_CHARS || !fitsLanguage(answer, language, "chip")) continue;
    if (answers.some((a) => a.toLocaleLowerCase() === answer.toLocaleLowerCase())) continue;
    answers.push(answer);
    if (answers.length === 3) break;
  }
  if (answers.length < 2) return null;
  const said = clean(parsed.description);
  const description = said && said.length <= DESCRIPTION_MAX_CHARS && fitsLanguage(said, language) ? said : null;
  return { text, answers, description };
}

/** A stored question as the app reads it (lib/features/cases/evidence_card.dart's ProofQuestion),
 * and the description as `aiDescription`. Both null when there's none. */
export function questionFields(question: EvidenceQuestion | null) {
  return {
    question: question ? { text: question.text, answers: question.answers, answer: question.answer ?? null } : null,
    aiDescription: question?.description ?? null,
  };
}
