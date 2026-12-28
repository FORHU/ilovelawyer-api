import { keepsFigures, type TranslationLanguage } from "./intake-translation";
import { EXPLANATION_TYPE, SOURCES_LABEL } from "./trace-stream.utils";

export type { TranslationLanguage };
/** A step's text by language (ConsultationTraceEvent.translations). A step that couldn't be
 * translated is kept there as itself, so it isn't asked for again. */
export type StepTranslations = Partial<Record<TranslationLanguage, string>>;

/** What a step's language and translations are read from. */
export interface TranslatableStep {
  type: string;
  summary: string;
  summaryLanguage?: string | null;
  translations?: unknown;
  createdAt: Date;
}

/** A run with no closing entry counts as finished once its last step is this old. */
const FINISHED_AFTER_MS = 60_000;

const TOOL_NAME = /[A-Za-z0-9]+(?:_[A-Za-z0-9]+)+/gu;
const QUOTED = /“[^”]*”|"[^"\n]*"|「[^」]*」|‘[^’]*’|(?<![\p{L}\d])'[^'\n]*'(?![A-Za-z])/gu;
const URL = /https?:\/\/\S+/gu;
/** "2019다12345", "2023가합1234": written the same in both languages. */
const CASE_NUMBER = /\d{2,4}[가-힣]{1,3}\d+/gu;
const LETTER = /\p{L}/u;
/** "확인했습니다.", "있어요": how a Korean sentence ends. Not 음, 함, 됨 or 임 ("검색함", "완료됨"): Korean steps end on
 * them too, but so do nouns an English step can end on (층간소음, 결함, 책임), so a line ending on one of them is
 * read by its other words. */
const KOREAN_ENDING = /(?:니다|[가-힣][다요])[.!?]?\s*$/u;
const ENGLISH_WORD = /\b(?:the|an?|was|were|is|are|for|to|of|and|with|in|from|on|by|has|have|it)\b/u;
/** A word in small letters is English prose, unlike a name ("Samsung Electronics") or ".pdf". */
const SMALL_LETTERS = /(?<![A-Za-z.])[a-z]{2,}\b/gu;

/** The language a step is written in. Its first line is the assistant's own sentence; what follows
 * may be the lawyer's question or a list of sources in another language. A tool name, a link, a case
 * number or a quotation in that line says nothing about it, and neither does a Korean law or company named in an
 * English sentence, or an English one in a Korean sentence. */
export function stepLanguage(text: string): TranslationLanguage {
  const own = text.replace(URL, " ").replace(TOOL_NAME, " ").replace(QUOTED, " ").replace(CASE_NUMBER, " ").split("\n").find((line) => LETTER.test(line)) ?? text;
  if (!/[가-힣]/u.test(own)) return "en";
  if (KOREAN_ENDING.test(own)) return "ko";
  const prose = own.replace(/\([^)]*\)/gu, " ");
  return ENGLISH_WORD.test(prose) || (prose.match(SMALL_LETTERS) ?? []).length >= 2 ? "en" : "ko";
}

/** `text` with the closing entry's fixed label in `language`. */
export function withSourcesLabel(text: string, language: TranslationLanguage): string {
  const other = SOURCES_LABEL[language === "ko" ? "en" : "ko"];
  return text.replace(`\n\n${other}\n`, `\n\n${SOURCES_LABEL[language]}\n`);
}

/** A step as the pane shows it in `language`. `waiting`: it has no version in that language yet. */
export function shownStep(step: TranslatableStep, language: TranslationLanguage): { summary: string; waiting: boolean } {
  const shown = (text: string) => (step.type === EXPLANATION_TYPE ? withSourcesLabel(text, language) : text);
  if (!LETTER.test(step.summary) || (step.summaryLanguage ?? stepLanguage(step.summary)) === language) return { summary: shown(step.summary), waiting: false };
  const translated = (step.translations as StepTranslations | null | undefined)?.[language];
  return { summary: shown(translated ?? step.summary), waiting: translated === undefined };
}

/** Whether a run has written its last step, going by the newest of `steps` (in order). */
export function isRunFinished(steps: readonly TranslatableStep[], now = Date.now()): boolean {
  const last = steps.at(-1);
  return !last || last.type === EXPLANATION_TYPE || now - last.createdAt.getTime() >= FINISHED_AFTER_MS;
}

/** Whether a translation can stand for its step: in the language asked for, with every tool name as
 * it was and the same figures (articles, case numbers, dates, amounts). */
export function isFaithfulStep(text: string, translation: string, language: TranslationLanguage): boolean {
  if (!translation.trim() || stepLanguage(translation) !== language) return false;
  if ((text.match(TOOL_NAME) ?? []).some((name) => !translation.includes(name))) return false;
  return keepsFigures(text.replace(TOOL_NAME, " "), translation.replace(TOOL_NAME, " "));
}
