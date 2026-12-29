import type { CaseIntake, IntakeEvent, IntakeItem, IntakePerson } from "../types/client-intake";
import type { TenantCode } from "../types/tenant-code";
import { currentAppLanguage } from "../context/app-language";
import { fitsOutputLanguage, participantKind } from "./client-intake-extract";
import { languageOf } from "./client-questions-plan";
import { isUnnamed, NO_NAME } from "./intake-people";
import { isRoleWord } from "./recording";

/** The languages the KR app switches between, the only site whose case file is translated. */
export type TranslationLanguage = "en" | "ko";
/** Each original line of the file and its translation. A line that couldn't be translated is kept as itself. */
export type LineTranslations = Record<string, string>;
export const hasLine = (lines: LineTranslations, line: string) => Object.prototype.hasOwnProperty.call(lines, line);
export type SavedTranslations = Partial<Record<TranslationLanguage, LineTranslations>>;
/** Case.titleTranslations: the title the AI suggested, in both languages. It only stands for the case's
 * title while that is still `source`, so a title the client types or edits is never translated. */
export interface TitleTranslations {
  source: string;
  en?: string;
  ko?: string;
}

/** The language a KR client has the app in, when the request says. */
export function translationLanguage(tenantCode: TenantCode | string | null | undefined): TranslationLanguage | null {
  const language = tenantCode === "KR" ? currentAppLanguage() : undefined;
  return language === "en" || language === "ko" ? language : null;
}

function titlesOf(row: { caseName: string; titleTranslations?: unknown }): TitleTranslations | null {
  const saved = row.titleTranslations as TitleTranslations | null | undefined;
  return saved?.source === row.caseName ? saved : null;
}

/** The case's title in the app's language, or as it is. */
export function shownTitle(row: { caseName: string; titleTranslations?: unknown }, tenantCode: TenantCode | string): string {
  const language = translationLanguage(tenantCode);
  return (language && titlesOf(row)?.[language]) || row.caseName;
}

/** Whether `title` is only the case's own title as the app showed it in another language, not one the client typed. */
export function isShownTitle(row: { caseName: string; titleTranslations?: unknown }, title: string): boolean {
  const titles = titlesOf(row);
  return !!titles && (title === titles.en || title === titles.ko);
}

/** An AI-suggested title that has no version in `language` yet. */
export function titleToTranslate(row: { caseName: string; titleTranslations?: unknown }, language: TranslationLanguage): string | null {
  const titles = titlesOf(row);
  return titles && !titles[language] ? titles.source : null;
}

/** Someone nobody has named goes by their part ("landlord"), which is translated. A real name stays. */
function shownPerson(p: IntakePerson, tr: (text: string) => string, language: TranslationLanguage): IntakePerson {
  // The part someone plays is read off their role, so it's settled before the role changes language.
  const kind = p.kind ?? participantKind(p);
  if (isUnnamed(p)) return { ...p, kind, name: tr(p.name), role: NO_NAME[language], text: tr(p.text) };
  return { ...p, kind, name: isRoleWord(p.name) ? tr(p.name) : p.name, role: tr(p.role), text: tr(p.text) };
}

/** The file with `tr` applied to every line the client reads. Ids, sources, dates, order and names stay. */
function mapLines(file: CaseIntake, language: TranslationLanguage, tr: (text: string) => string): CaseIntake {
  const item = <T extends IntakeItem>(i: T): T => ({ ...i, text: tr(i.display ?? i.text), display: undefined });
  const items = <T extends IntakeItem>(list: T[]): T[] => list?.map(item);
  const people = (list: IntakePerson[]) => list?.map(p => shownPerson(p, tr, language));
  const f = file.formFields;
  return {
    ...file,
    summary: file.summary && tr(file.summary),
    people: people(file.people),
    timeline: items<IntakeEvent>(file.timeline),
    facts: items(file.facts),
    goals: items(file.goals),
    concerns: items(file.concerns),
    questionsForLawyer: items(file.questionsForLawyer),
    deadlines: items(file.deadlines),
    missing: file.missing?.map(m => ({ ...m, question: tr(m.question), why: tr(m.why) })),
    conflicts: file.conflicts?.map(c => ({ ...c, description: tr(c.description) })),
    storySoFar: file.storySoFar?.map(l => ({ ...l, text: tr(l.text) })),
    formFields: {
      ...f,
      ...(f.incidentTown && { incidentTown: item(f.incidentTown) }),
      ...(f.opponents && { opponents: people(f.opponents) }),
      parties: people(f.parties),
      witnesses: people(f.witnesses),
      venue: f.venue && tr(f.venue),
      timeline: items(f.timeline),
      clientGoals: items(f.clientGoals),
      relationship: items(f.relationship),
      roleAndTerms: items(f.roleAndTerms),
      reasonGiven: items(f.reasonGiven),
      ...(f.currentStatus && { currentStatus: items(f.currentStatus) }),
    },
  };
}

/** The lines of the file that aren't in `language`, each once. */
export function linesToTranslate(file: CaseIntake, language: TranslationLanguage): string[] {
  const lines = new Set<string>();
  mapLines(file, language, text => {
    if (text && /\p{L}/u.test(text) && (languageOf(text) === "ko") !== (language === "ko")) lines.add(text);
    return text;
  });
  return [...lines];
}

export function translateFile(file: CaseIntake, lines: LineTranslations, language: TranslationLanguage): CaseIntake {
  return { ...mapLines(file, language, text => (text && hasLine(lines, text) ? lines[text]! : text)), storyLanguage: language };
}

const MONTH = /\b(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\b/gu;
const MONTH_ORDER = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FOREIGN_MONEY = /\$|\bdollars?\b|\bUSD\b|달러|\d\s?[십백천만]*(?:불|\s불(?!\p{Script=Hangul}{2}))/iu;
const HANGUL_DIGITS = "일이삼사오육칠팔구";
/** Small numbers are often written out in the other language. */
const SMALL: Record<number, RegExp> = {
  2: /\b(?:two|second|twice|both|couple)\b|(?:^|\s)(?:두|둘|이틀)/iu, 3: /\b(?:three|third)\b|(?:^|\s)(?:세|셋|사흘)/iu, 4: /\b(?:four|fourth)\b|(?:^|\s)(?:네|넷|나흘)/iu,
  5: /\b(?:five|fifth)\b|다섯|닷새/iu, 6: /\b(?:six|sixth)\b|여섯/iu, 7: /\b(?:seven|seventh)\b|일곱/iu, 8: /\b(?:eight|eighth)\b|여덟/iu, 9: /\b(?:nine|ninth)\b|아홉/iu,
  10: /\b(?:ten|tenth)\b|(?:^|\s)열/iu, 11: /\beleven(?:th)?\b|열한/iu, 12: /\b(?:twelve|twelfth)\b|열두/iu, 13: /\bthirteen/iu, 14: /\bfourteen/iu, 15: /\bfifteen/iu,
  16: /\bsixteen/iu, 17: /\bseventeen/iu, 18: /\beighteen/iu, 19: /\bnineteen/iu, 20: /\btwent(?:y|ieth)\b/iu, 30: /\bthirt(?:y|ieth)\b/iu,
};
const UNIT: Record<string, number> = { 십: 10, 백: 100, 천: 1e3, 만: 1e4, 억: 1e8, 조: 1e12, thousand: 1e3, million: 1e6, billion: 1e9, trillion: 1e12 };

/** "1억 2,000만", "3천5백만": what is before 만, 억 or 조 is counted in it. */
function koreanAmount(text: string): number {
  let total = 0, section = 0, n = 0;
  for (const token of text.match(/\d+(?:\.\d+)?|[십백천만억조]/gu) ?? []) {
    const unit = UNIT[token];
    if (!unit) n = Number(token);
    else if (unit < 1e4) { section += (n || 1) * unit; n = 0; }
    else { total += (section + n || 1) * unit; section = n = 0; }
  }
  return Math.round(total + section + n);
}

/** The figures of a line by value, however its language writes them: "8 million", "800만" and "8,000,000" are
 * the same, and so are "2026.03.02" and "March 2, 2026", or "18:00" and "6 p.m.". */
function figures(line: string) {
  const months = new Set<number>(), times = new Set<number>(), halves = new Set<string>(), large = new Set<number>(), small = new Set<number>();
  const at = (hour: string, minute = 0, half = "") => {
    const time = (Number(hour) % 12) * 60 + minute;
    times.add(time);
    if (/^(?:a|오전)/iu.test(half)) halves.add(`${time} am`);
    if (/^(?:p|오후)/iu.test(half) || (Number(hour) > 12 && Number(hour) < 24)) halves.add(`${time} pm`);
    return " ";
  };
  let text = line.normalize("NFKC").replace(/(\d),(?=\d{3}(?!\d))/gu, "$1")
    // Dates: "2026.03.02", "26.3.2.", "2026.3.", "'26년 3월".
    .replace(/(?<!\d)(\d{4})\s?[./-]\s?(\d{1,2})\s?[./-]\s?(\d{1,2})(?!\d)/gu, "$1년 $2월 $3일")
    .replace(/(?<![\d.])(\d{2})\.\s?(\d{1,2})\.\s?(\d{1,2})(?!\d)/gu, "20$1년 $2월 $3일")
    .replace(/(?<![\d.])((?:19|20)\d{2})\.\s?(0?[1-9]|1[0-2])(?!\d)/gu, "$1년 $2월 ").replace(/'(\d{2})년/gu, "20$1년")
    // "300 만 원", "2천 만 원": the unit belongs to the figure before the space.
    .replace(/(\d)\s+(?=[십백천만억]+\s?원)/gu, "$1").replace(/(\d[십백천])\s+(?=[만억]\s?원)/gu, "$1")
    // Ranges share their unit: "3~5월", "300~350만 원", "3 to 3.5 million".
    .replace(/(\d+)(\s?[~∼-]\s?)(?=\d+월)/gu, "$1월$2")
    .replace(/(\d+(?:\.\d+)?)(\s?[~∼-]\s?)(?=\d+(?:\.\d+)?\s?([천만억조]+)\s?원)/gu, "$1$3$2")
    .replace(/(\d+(?:\.\d+)?)(\s?(?:to|or|-|–|(?<=\bbetween\s\d+(?:\.\d+)?\s)and)\s?)(?=\d+(?:\.\d+)?\s?(thousand|million|billion|trillion)\b)/giu, "$1 $3$2")
    // Hours too, but not 오전 or p.m.: "오전 9시부터 6시까지" ends in the evening.
    .replace(/(?<!\d|\b(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s)(\d{1,2})(\s?(?:to|-|–|(?<=\bbetween\s\d{1,2}\s)and)\s?)(?=\d{1,2}(?:\s?[ap]\.?m\b|\s?o['’]clock))/giu, "$1 o'clock$2").replace(/(?<!\d)(\d{1,2})(\s?[~∼-]\s?)(?=\d{1,2}시(?!간))/gu, "$1시$2")
    .replace(/(\d)\s?M(?=\s?(?:won|KRW)\b)/gu, "$1 million")
    // Amounts in Hangul alone: "삼백만 원", "천만 원".
    .replace(/(?<![\d\p{Script=Hangul}])(?<!(?<!\p{Script=Hangul})(?:몇|수|여러)\s)[일이삼사오육칠팔구십백천만억]*[십백천만억](?=\s?원)/gu, m => m.replace(/[일이삼사오육칠팔구]/gu, d => String(HANGUL_DIGITS.indexOf(d) + 1)).replace(/^(?=[십백천만억])/u, "1"))
    .replace(/\bMay(?=\s(?:I|we|he|she|they|you|it|the)\b)/gu, " ").replace(MONTH, m => { months.add(MONTH_ORDER.indexOf(m.slice(0, 3)) + 1); return " "; })
    .replace(/(?<!\d)(\d{1,2})월/gu, (_, m: string) => { months.add(Number(m)); return " "; })
    .replace(/(오전|오후)?\s?(?<!\d)(\d{1,2}):(\d{2})(?!\d)(?:\s?([ap])\.?m\b\.?)?/giu, (_, ko: string | undefined, h: string, m: string, en?: string) => at(h, Number(m), ko ?? en))
    .replace(/(?<!\d)(\d{1,2})(?:\s?([ap])\.?m\b\.?|\s?o['’]clock)/giu, (_, h: string, en?: string) => at(h, 0, en))
    .replace(/(오전|오후)?\s?(?<!\d)(\d{1,2})시(?!간)(?:\s?(\d{1,2})분|\s?(반))?/gu, (_, ko: string | undefined, h: string, m?: string, half?: string) => at(h, half ? 30 : Number(m ?? 0), ko))
    .replace(/\bnoon\b|\bmidnight\b|정오|자정/giu, () => at("0"))
    // An article of a law ("제23조", "750조 1항", "제76조의2"), not a trillion.
    .replace(/제\s?(\d+)\s?조/gu, " $1 ").replace(/(\d+)조(?=\s?제?\s?\d+\s?항)/gu, "$1 ").replace(/(\d+)조(?!\s?(?:\d|원))/gu, "$1 ");
  const add = (value: number) => { (value >= 1000 ? large : small).add(value); return " "; };
  text = text.replace(/(?:\d+(?:\.\d+)?\s?[십백천만억조]+\s?)+(?:\d+(?=\s?원))?/gu, m => add(koreanAmount(m)))
    .replace(/(\d+(?:\.\d+)?)\s?(thousand|million|billion|trillion)\b/giu, (_, n: string, unit: string) => add(Math.round(Number(n) * UNIT[unit.toLowerCase()]!)))
    .replace(/\d+(?:\.\d+)?/gu, n => add(Number(n)));
  return { months, times, halves, large, small, writtenOut: /\b(?:hundred|thousand|million|billion|trillion)\b|[십백천만억]\s?원/iu.test(text) };
}

const within = (some: Set<number>, all: Set<number>) => [...some].every(n => all.has(n));

/** Whether a translation can stand for its line: in the language asked for, with the same amounts, years,
 * months, times and counts, and its bold marks still in pairs. */
export function isFaithful(line: string, translation: string, language: TranslationLanguage): boolean {
  if (!translation.trim() || !fitsOutputLanguage(translation, language)) return false;
  if ((translation.match(/\*\*/gu)?.length ?? 0) % 2) return false;
  return keepsFigures(line, translation);
}

/** Whether a translation says the same amounts, years, months, times and counts as its line. */
export function keepsFigures(line: string, translation: string): boolean {
  const [from, to] = [figures(line), figures(translation)];
  if (!within(from.large, to.large) || !within(from.months, to.months) || !within(from.times, to.times)) return false;
  // 9 a.m. isn't 9 p.m., where both say which.
  if ([...from.halves].some(half => !to.halves.has(half) && to.halves.has(half.replace(/am|pm/u, m => (m === "am" ? "pm" : "am"))))) return false;
  if (FOREIGN_MONEY.test(translation) && !FOREIGN_MONEY.test(line)) return false;
  // A figure the line doesn't have is a changed one, unless the line has it in words ("ten million won").
  if ((!from.writtenOut && !within(to.large, from.large)) || !within(to.months, from.months)) return false;
  return [...from.small].every(n => n <= 1 || to.small.has(n) || !!SMALL[n]?.test(translation));
}
