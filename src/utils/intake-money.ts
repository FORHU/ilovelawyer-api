import type { IntakeItem } from "../types/client-intake";
import { isClientAccount, isFormNote } from "./intake-form-note";

// Keep the source spelling for literal corrections. Compare won by value because both
// "2천만 원" and "20,000,000원" are ordinary ways of writing the same amount.
const DECIMAL = "\\d+(?:,\\d+)*(?:\\.\\d+)?";
const WON_DIGIT = `(?:${DECIMAL}|[영일이삼사오육칠팔구])`;
const WON_NUMBER = `(?:(?:(?:${WON_DIGIT}\\s*)?[십백천만억조]\\s*)+${WON_DIGIT}?|${WON_DIGIT})`;
export const MONEY_LITERAL = new RegExp(`[£$₱€]\\s*${DECIMAL}|₩\\s*${WON_NUMBER}(?:\\s*원)?|(?:(?=\\d)(?<![\\d,.])|(?<![가-힣\\d,.]))${WON_NUMBER}\\s*원`, "gu");
export function moneyKey(literal: string): string {
  const compact = literal.replace(/[\s,]/gu, "");
  if (!compact.startsWith("₩") && !compact.endsWith("원")) {
    const [whole, fraction] = compact.split(".");
    const cents = fraction?.replace(/0+$/u, "");
    return cents ? whole + "." + cents : whole!;
  }
  const number = compact.replace(/^₩|원$/gu, "");
  const digits = "영일이삼사오육칠팔구";
  const units: Record<string, number> = { 십: 10, 백: 100, 천: 1000, 만: 1e4, 억: 1e8, 조: 1e12 };
  let total = 0;
  let group = 0;
  let coefficient: number | undefined;
  for (const part of number.match(/\d+(?:\.\d+)?|./gu) ?? []) {
    const unit = units[part];
    if (!unit) {
      coefficient = digits.includes(part) ? digits.indexOf(part) : Number(part);
      continue;
    }
    if (unit < 10000) {
      group += (coefficient ?? 1) * unit;
    } else {
      total += (group + (coefficient ?? (group ? 0 : 1))) * unit;
      group = 0;
    }
    coefficient = undefined;
  }
  const won = total + group + (coefficient ?? 0);
  return Number.isSafeInteger(won) ? `₩${won}` : compact;
}

/** How every case fact shown to the client is worded, wherever it is written. */
export const CASE_FACT_WORDING = "a short third-person case fact in the client's language that reads on its own as a complete sentence, not their words as typed: no first person, no conversational phrasing, no retracted figure, and no he, she, his or her that the client didn't use (“the client’s son”, not “his son”). Keep names and amounts exactly as written";

/** A reworded fact for showing must say what the client's clause says. It keeps the clause's amounts
 * (a retracted figure may go) and states none the context doesn't, and it keeps a negation and the
 * direction of a payment. Corrections also find and replace amounts, so they must survive. This
 * catches the common slips; it cannot check meaning, so the clause stays the cited source. */
export function rewordingOf(display: unknown, clause: string, context = clause): string | undefined {
  if (typeof display !== "string") return undefined;
  const text = display.trim();
  if (!text || text.length > 300) return undefined;
  const amounts = (value: string) => (value.match(MONEY_LITERAL) ?? []).map(moneyKey);
  const shown = new Set(amounts(text));
  const sourced = new Set(amounts(`${clause}\n${context}`));
  if ([...shown].some(amount => !sourced.has(amount))) return undefined;
  // A correction ("£240, not £210") is checked as what it affirms; its "not" retracts a figure.
  const affirmed = amountCorrection(clause)?.affirmed ?? clause;
  if (amounts(affirmed).some(amount => !shown.has(amount))) return undefined;
  if (NEGATION.test(affirmed) !== NEGATION.test(text)) return undefined;
  const paid = PAID.test(affirmed), received = RECEIVED.test(affirmed);
  if (paid !== received && (paid ? RECEIVED.test(text) && !PAID.test(text) : PAID.test(text) && !RECEIVED.test(text))) return undefined;
  return withoutGuessedGender(text, `${clause}\n${context}`);
}

const GENDERED = /\b(?:he|she|his|her|hers|him|himself|herself)\b/iu;
/** Words after "her" that make it "the client" rather than "the client's" ("told her that"). */
const NOT_A_NOUN = /^(?:to|and|or|but|that|about|on|in|into|for|with|by|at|from|again|back|up|off|out|so|because|if|when|until|after|before|the|a|an|this|these|those|it|was|is|had|has|would|could|should|will|can|did|not|any|anything|nothing|money|[.,;:!?])$/iu;

/** #928: a client who wrote "my son" didn't say whether they are a man or a woman, so "his son" is
 * a guess. In a reworded English fact, a gendered word the source never uses becomes "the client"
 * ("the client's son"). A source that uses one ("my landlord said he…") keeps the wording as is. */
export function withoutGuessedGender(text: string, source: string): string {
  if (!GENDERED.test(text) || GENDERED.test(source)) return text;
  const words = text.split(/(\s+)/u);
  const out = words.map((word, i) => {
    const match = /^(\W*)(he|she|his|her|hers|him|himself|herself)(\W*)$/iu.exec(word);
    if (!match) return word;
    const [, before, pronoun, after] = match as unknown as [string, string, string, string];
    const lower = pronoun.toLowerCase();
    const next = words.slice(i + 1).find(w => w.trim())?.replace(/^\W+/u, "") ?? "";
    let replacement: string;
    if (lower === "himself" || lower === "herself") replacement = "themselves";
    else if (lower === "his" || lower === "hers") replacement = "the client's";
    else if (lower === "her") replacement = !after && next && !NOT_A_NOUN.test(next.replace(/\W+$/u, "")) ? "the client's" : "the client";
    else replacement = "the client";
    const atStart = i === 0 || /[.!?]\s*$/u.test(words.slice(0, i).join("").trimEnd().slice(-1));
    if (pronoun[0] === pronoun[0]!.toUpperCase() || atStart) replacement = replacement[0]!.toUpperCase() + replacement.slice(1);
    return before + replacement + after;
  });
  return out.join("");
}

// English, Korean and Filipino. Words for "no", "not", "never" and "not yet".
const NEGATION = /\b(?:not|never|no|none|nothing|neither|nor|without|hindi|wala|walang|huwag)\b|n['’]t\b|않|안\s|못|없|아니|미지급|미납/iu;
const PAID = /\b(?:pa(?:id|y|ys|ying)|sent|transferred|deposited|nagbayad|binayaran|nababayaran|magbabayad|bayad)\b|지급|냈|납부|송금/iu;
const RECEIVED = /\b(?:receiv\w*|got|refunded|natanggap|tinanggap|ibinalik)\b|받았|받은|돌려받|환불받|입금받/iu;

type MoneyCorrection ={ before: string; after: string; affirmed: string };
const QUOTATION = /“[^”]*”|"[^"]*"|‘[^’]*’|(?<!\w)'[^'\n]*'(?!\w)/gu;

/** Recognise explicit corrections between adjacent currency literals. Other amounts in
 * the same account (a total, a partial refund, an offer) do not establish a correction. */
export function amountCorrection(text: string, replace?: { before: string; after: string }): MoneyCorrection | undefined {
  for (const sentence of text.split(/(?<=[.!?。！？])\s+|[\r\n]+/u)) {
    if (/[?？]/u.test(sentence)) continue;
    const quotes = [...sentence.matchAll(QUOTATION)];
    const amounts = [...sentence.matchAll(MONEY_LITERAL)];
    for (let i = 1; i < amounts.length; i++) {
      const left = amounts[i - 1]!, right = amounts[i]!;
      if (quotes.some(q => q.index! <= right.index! && q.index! + q[0].length > left.index!)) continue;
      const prefix = sentence.slice(0, left.index);
      const between = sentence.slice(left.index! + left[0].length, right.index).trim();
      const suffix = sentence.slice(right.index! + right[0].length);
      if (moneyKey(left[0]) === moneyKey(right[0])) continue;
      if (/^,?\s*(?:not|hindi(?:\s+ang)?)$/iu.test(between) && !/(?:\bnot|\bhindi)\s*$/iu.test(prefix)) {
        return { before: right[0], after: left[0], affirmed: prefix + left[0] + suffix.replace(/^,(?=\s)/u, "") };
      }
      const denied = /(?:\bnot|\bhindi(?:\s+ang)?)\s*$/iu;
      if (/^(?:이|가)?\s*(?:아니라|아니고)$/u.test(between) || (denied.test(prefix) && /^,?\s*(?:but|kundi)$/iu.test(between))) {
        return { before: left[0], after: right[0], affirmed: prefix.replace(denied, "") + right[0] + suffix };
      }
    }
  }
  // The interpreter can also identify a replacement whose two values are in
  // different clauses. A reviewed pair can supply the direction in any language.
  if (replace && [replace.before, replace.after].every(value => value.match(MONEY_LITERAL)?.[0] === value)) {
    const amounts = (text.replace(QUOTATION, "").match(MONEY_LITERAL) ?? []).map(moneyKey);
    const before = moneyKey(replace.before), after = moneyKey(replace.after);
    if (before !== after && amounts.includes(before) && amounts.includes(after)) return { ...replace, affirmed: replace.after };
  }
}

function termText(affirmed: string): string {
  // Change the speaker's narrative voice only. A quotation attributed to someone
  // else must retain its pronouns, even when the narrator also speaks in the first person.
  let firstPerson = false;
  const parts = affirmed.trim().split(new RegExp("(" + QUOTATION.source + ")", "u"));
  const narrative = parts.map((part, index) => {
    if (index % 2) return part;
    firstPerson ||= /\b(?:I|my|me|mine|myself)\b/iu.test(part);
    return part.replace(/\bactually\s+/iu, "")
      .replace(/\bI(?: am|['’]m)\b/giu, "they are").replace(/\bI was\b/giu, "they were")
      .replace(/\bI\b/gu, "they").replace(/\bmy\b/giu, "their").replace(/\bme\b/giu, "them")
      .replace(/\bmine\b/giu, "theirs").replace(/\bmyself\b/giu, "themself");
  }).join("").replace(/^(?:(?:correction|actually|in fact)\s*[:,]\s*)+/iu, "")
    .replace(/^(?:it (?:was|is)|the amount (?:was|is))\s+(?=[£$€₩₱\d])/iu, "")
    .replace(/[.。]$/u, "").trim();
  const text = firstPerson ? "The speaker reports " + narrative.replace(/^The\b/u, "the") : narrative;
  return text.length ? text[0]!.toLocaleUpperCase() + text.slice(1) : text;
}

/** Only reuse context from a unique term with the same amount. If the corrected
 * clause names what happened, require it to share wording with that term. */
function projectTermCorrection(correction: MoneyCorrection, prior: string[], alreadyApplied?: Set<string>): { value: string; index: number } {
  const { before, after } = correction;
  const affirmed = termText(correction.affirmed);
  const words = (value: string) => termText(value).replace(MONEY_LITERAL, "").toLowerCase().match(/[\p{L}]{2,}/gu) ?? [];
  const relevant = words(affirmed).filter(word => !/^(?:the|ang|ay|na|po)$/u.test(word));
  const matches = prior.flatMap((term, index) => {
    const literals = term.match(MONEY_LITERAL) ?? [];
    const amounts = literals.map(moneyKey);
    if (!amounts.includes(moneyKey(before)) && !alreadyApplied?.has(term)) return [];
    if (amounts.filter(a => a === moneyKey(before) || a === moneyKey(after)).length !== 1) return [];
    if ([...term.matchAll(QUOTATION)].some(q => q[0].match(MONEY_LITERAL))) return [];
    const tokens = words(term);
    const startsWithAmount = term.trimStart().startsWith(literals[0]!);
    if (!relevant.every(word => (startsWithAmount && /^(?:he|she|they|it)$/u.test(word)) ||
      tokens.some(token => word === token || (/^[가-힣]{2,}$/u.test(token) && word.startsWith(token))))) return [];
    return [index];
  });
  if (matches.length !== 1) return { value: affirmed, index: -1 };
  const index = matches[0]!;
  return { index, value: termText(prior[index]!.replace(MONEY_LITERAL, amount => moneyKey(amount) === moneyKey(before) ? after : amount)) };
}

export function correctedTermsValue(text: string, prior: string[], replace?: { before: string; after: string }, alreadyApplied?: Set<string>): string | undefined {
  const correction = amountCorrection(text, replace);
  if (!correction) return undefined;
  const { index, value } = projectTermCorrection(correction, prior, alreadyApplied);
  const values = prior.slice();
  if (index < 0) values.push(value);
  else values[index] = value;
  return [...new Set(values)].join(" · ");
}

/** Replay client corrections in source order. Keep the document's own wording and
 * keep both message citations when an earlier term supplies the description. */
export function currentTerms(items: IntakeItem[], messageOrder?: Map<string, number>): IntakeItem[] {
  // One message can correct several amounts, one sentence each. Each is replayed on its own and
  // the pieces are joined again after, keeping the item's own wording for the whole message.
  const pieces = new Map<IntakeItem, IntakeItem[]>();
  for (const item of items) {
    const sentences = item.text.split(/(?<=[.!?。！？])\s+/u);
    if (!item.sources.every(isClientAccount) || sentences.filter(sentence => amountCorrection(sentence)).length < 2) continue;
    pieces.set(item, sentences.map((text, i) => ({ id: `${item.id}:${i}`, text, sources: item.sources })));
  }
  if (pieces.size) {
    const replayed = currentTerms(items.flatMap(item => pieces.get(item) ?? [item]), messageOrder);
    return replayed.flatMap(term => {
      const whole = [...pieces.keys()].find(item => term.id.startsWith(`${item.id}:`));
      if (!whole) return [term];
      const own = replayed.filter(other => other.id.startsWith(`${whole.id}:`));
      if (own[0] !== term) return [];
      return [{ ...whole, text: own.map(t => t.text.replace(/[.。]?$/u, ".")).join(" "), sources: [...new Map(own.flatMap(t => t.sources).map(s => [JSON.stringify(s), s])).values()] }];
    });
  }
  const result = items.slice();
  const position = (item: IntakeItem) => Math.max(-1, ...item.sources.map(s => messageOrder?.get(s.messageId ?? "") ?? -1));
  const byDate = items.filter(item => item.sources.length && item.sources.every(isClientAccount)).sort((a, b) => position(a) - position(b));
  for (const item of byDate) {
    const correction = amountCorrection(item.text);
    if (!correction) continue;
    const index = result.indexOf(item);
    if (index < 0) continue;
    const earlier = result.filter((other, i) => other !== item && other.sources.length && other.sources.every(isClientAccount) &&
      // The form was written before anything said in the Interview, so it only corrects itself.
      (!item.sources.every(isFormNote) || other.sources.every(isFormNote)) && (position(item) >= 0 ? position(other) < position(item) : i < index));
    const current = projectTermCorrection(correction, earlier.map(term => term.text));
    const previous = earlier[current.index];
    const sources = [...(previous?.sources ?? []).filter(s => !item.sources.some(source => s.messageId === source.messageId)), ...item.sources];
    result[index] = { ...item, text: current.value, sources };
    if (previous) result.splice(result.indexOf(previous), 1);
  }
  return result;
}
