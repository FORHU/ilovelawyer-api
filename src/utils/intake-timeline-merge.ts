import type { IntakeEvent, IntakeSource } from "../types/client-intake";

/** Words that tell two events apart no better than any other sentence would. */
const FILLER = new Set([
  "a", "an", "the", "to", "of", "in", "on", "at", "by", "from", "for", "with", "and", "or", "but", "that", "this", "these", "those",
  "was", "were", "is", "are", "be", "been", "being", "it", "its", "they", "them", "their", "he", "him", "his", "she", "her", "would", "will",
  "has", "had", "have", "as", "into", "about", "after", "before", "then", "also", "client", "clients", "us", "we", "our", "you", "your",
  // Filipino (Taglish) particles and pronouns, which PH files can be written in.
  "ang", "ng", "mga", "sa", "si", "ni", "kay", "na", "ay", "at", "o", "ko", "ako", "akin", "niya", "siya", "kanya", "nila", "sila", "kanila",
  "namin", "kami", "natin", "tayo", "mo", "ikaw", "ka", "kliyente", "noong", "nang", "para", "mula", "hanggang", "ito", "iyon", "yung", "yun",
  "po", "din", "rin", "lang", "pa", "ba", "daw", "raw", "may", "kung", "dahil", "pero", "nung",
]);
/** A month name is part of the date, which is compared on its own. */
const MONTHS = new Set([
  "january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec",
  "enero", "pebrero", "marso", "abril", "mayo", "hunyo", "hulyo", "agosto", "setyembre", "oktubre", "nobyembre", "disyembre",
]);
/** "paid" and "not paid" from one message are two different statements. */
const NEGATIONS = new Set(["not", "no", "never", "without", "cannot", "cant", "didnt", "dont", "wasnt", "werent", "isnt", "wont", "hindi", "huwag", "wala"]);
const HANGUL = /\p{Script=Hangul}/u;

function tokens(text: string): { words: Set<string>; negations: Set<string> } {
  const words = new Set<string>(), negations = new Set<string>();
  for (const word of text.normalize("NFC").toLowerCase().replace(/['’]/g, "").split(/[^\p{L}\p{N}]+/u)) {
    if (!word || /\p{N}/u.test(word) || MONTHS.has(word) || FILLER.has(word)) continue;
    if (NEGATIONS.has(word)) { negations.add(word); continue; }
    if (!HANGUL.test(word)) { words.add(word); continue; }
    // Korean attaches particles and endings to the word, so compare two-syllable pieces instead.
    // "의뢰인" (the client) is in nearly every line, like "client" above.
    if (word.startsWith("의뢰인")) continue;
    for (let i = 0; i + 1 < word.length; i++) words.add(word.slice(i, i + 2));
  }
  return { words, negations };
}

/** How far two wordings overlap: the words they share, and that count as a share of the shorter
 * one's words, after filler, dates and numbers are left out. Null when one negates what the other
 * doesn't ("paid" / "not paid"), or one has no words left. */
function overlap(a: string, b: string): { shared: number; share: number } | null {
  const ta = tokens(a), tb = tokens(b);
  if (ta.negations.size !== tb.negations.size || [...ta.negations].some(w => !tb.negations.has(w))) return null;
  if (!ta.words.size || !tb.words.size) return null;
  let shared = 0;
  for (const w of ta.words) if (tb.words.has(w)) shared++;
  return { shared, share: shared / Math.min(ta.words.size, tb.words.size) };
}

/** Whether two wordings plausibly describe one thing: at least half the words of the shorter one
 * also appear in the other. "joined the design agency" and "joined on 1 June 2023" share "joined";
 * "joined" and "signed a contract" share nothing. */
export function similarEventWording(a: string, b: string): boolean {
  const o = overlap(a, b);
  return Boolean(o && o.shared > 0 && o.share >= 0.5);
}

const citedPlace = (s: IntakeSource) => s.kind === "DOCUMENT" ? `D|${s.documentId}|${s.page ?? ""}` : `${s.kind}|${s.messageId ?? ""}`;

/** One real-world event read twice: the same date, and either at least one message or document page
 * in common and wording that overlaps, or (when the client told it again in a later message) wording
 * that mostly matches: three quarters of the shorter one's words, at least two of them unless the
 * event has a full date. Two different events on the same day (joined the company, signed a
 * contract) don't share their words, so they stay apart. */
export function sameTimelineEvent(a: Pick<IntakeEvent, "text" | "date" | "datePrecision" | "sources">, b: Pick<IntakeEvent, "text" | "date" | "datePrecision" | "sources">): boolean {
  if ((a.date ?? null) !== (b.date ?? null) || (a.date && a.datePrecision !== b.datePrecision)) return false;
  if (a.text.trim().toLowerCase() === b.text.trim().toLowerCase()) return true;
  const places = new Set(a.sources.map(citedPlace));
  if (b.sources.some(s => places.has(citedPlace(s)))) return similarEventWording(a.text, b.text);
  const o = overlap(a.text, b.text);
  return Boolean(o && o.share >= 0.75 && o.shared >= (a.date && a.datePrecision === "DAY" ? 1 : 2));
}

export const sameIntakeSource = (a: IntakeSource, b: IntakeSource) =>
  a.kind === b.kind && a.messageId === b.messageId && a.documentId === b.documentId && a.quote === b.quote && a.page === b.page;

/** Each event once: the first wording stays and the later ones' sources are folded into it. Items
 * with the same id are always one event. Doesn't change its input. */
export function mergeSameEvents<T extends IntakeEvent>(events: T[]): T[] {
  const kept: T[] = [];
  for (const event of events) {
    const twin = kept.find(k => k.id === event.id || sameTimelineEvent(k, event));
    if (!twin) {
      kept.push({ ...event, sources: [...event.sources] });
      continue;
    }
    for (const s of event.sources) if (!twin.sources.some(t => sameIntakeSource(t, s))) twin.sources.push(s);
  }
  return kept;
}
