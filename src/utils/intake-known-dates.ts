import type { CaseIntake } from "../types/client-intake";

const MONTHS = ["jan|enero", "feb|pebrero", "mar|marso", "apr|abril", "may|mayo", "jun|hunyo", "jul|hulyo", "aug|agosto", "sep|setyembre", "oct|oktubre", "nov|nobyembre", "dec|disyembre"]
  .map(names => new RegExp(`^(?:${names})`, "iu"));
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|enero|pebrero|marso|abril|mayo|hunyo|hulyo|agosto|setyembre|oktubre|nobyembre|disyembre)";
const DAY_MONTH = new RegExp(`(?:\\bika-|\\b)(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+|ng\\s+)?(${MONTH})\\b|\\b(${MONTH})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b|(\\d{1,2})\\s*월\\s*(\\d{1,2})\\s*일`, "giu");
const ASKS_YEAR = /\b(?:what|which) years?\b|몇\s*년|\b(?:anong|aling) taon\b/iu;
/** What is left of a question once its days are taken out, when it asks nothing but their year. */
const ONLY_YEAR = /^(?:\s|[,.?'"]|\b(?:in|what|which|years?|is|are|was|were|does|do|did|the|dates?|and|or|of|for|refer|to|happen|fall|anong|aling|taon|ang|at|ng|noong)\b|몇\s*년(?:도)?|인가요|이었나요|였나요|입니까|인지|은|는|과|와|이|가|의|날짜)*$/iu;

/** Leaves out a question asking only which year some days were in, when the file has each in full. */
export function withoutKnownYears(missing: CaseIntake["missing"], dated: { date: string | null; datePrecision?: string }[]): CaseIntake["missing"] {
  const years = new Map<string, Set<string>>();
  for (const { date, datePrecision = "DAY" } of dated) {
    if (!date || datePrecision !== "DAY") continue;
    const day = date.slice(5);
    years.set(day, (years.get(day) ?? new Set()).add(date.slice(0, 4)));
  }
  return missing.filter(({ question }) => {
    if (!ASKS_YEAR.test(question) || !ONLY_YEAR.test(question.replace(DAY_MONTH, " "))) return true;
    const days = [...question.matchAll(DAY_MONTH)].map(([, d1, m1, m2, d2, m3, d3]) => {
      const month = m3 ?? String(MONTHS.findIndex(name => name.test((m1 ?? m2)!)) + 1);
      return `${month.padStart(2, "0")}-${(d1 ?? d2 ?? d3)!.padStart(2, "0")}`;
    });
    return !days.length || days.some(day => years.get(day)?.size !== 1);
  });
}
