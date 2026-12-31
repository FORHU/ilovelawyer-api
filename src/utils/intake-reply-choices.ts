import { fitsLanguage, type PlanLanguage } from "./client-questions-plan";

// The writer chooses which of these fit the current turn. Only the client can supply a missing fact.
const gapLabels = {
  en: ["I need to check the date","I only remember roughly when","I need to check first","Leave this detail open for now"],
  ko: ["날짜를 확인해 볼게요","대략적인 시기만 기억나요","먼저 확인해 볼게요","이 부분은 나중에 답할게요"],
  tl: ["Titingnan ko muna ang petsa","Tantiya lang ang naaalala ko","Titingnan ko muna","Balikan natin ito mamaya"],
};

const preparationLabels = {
  en: ["Shorten the draft","Help me build a timeline","Compare the two accounts","Show me the relevant passage","Show me an example"],
  ko: ["초안을 줄여 주세요","시간순으로 정리해 주세요","두 진술을 비교해 주세요","관련 구절을 보여 주세요","예시를 보여 주세요"],
  tl: ["Paikliin ang draft","Tulungan mo akong gumawa ng timeline","Ihambing ang dalawang salaysay","Ipakita ang kaugnay na bahagi","Magpakita ng halimbawa"],
};

export const replyLabels = {
  en: [...gapLabels.en, ...preparationLabels.en],
  ko: [...gapLabels.ko, ...preparationLabels.ko],
  tl: [...gapLabels.tl, ...preparationLabels.tl],
};

export function isGapChoice(label: string, language?: PlanLanguage) {
  if (language) return gapLabels[language].includes(label);
  return Object.values(gapLabels).some(labels => labels.includes(label));
}

// Free-form chips can request work on material already discussed. An independent reader
// checks relevance and attribution. A suggested action never supplies evidence of an event.
function isPreparationRequest(label: string, language: PlanLanguage) {
  if (!/^[^.!?。！？\r\n]{4,95}[.]?$/u.test(label)) return false;
  const form = {
    en: /^(?:compare|group|sort|organi[sz]e|summari[sz]e|shorten|outline|format|list|show me|draft|help me (?:compare|group|sort|organi[sz]e|summari[sz]e|outline))\s/iu,
    ko: /(?:정리해|비교해|요약해|분류해|줄여|보여|나눠|작성해)\s*주세요[.]?$/u,
    tl: /^(?:ihambing|ibuod|ayusin|pangkatin|ilista|ipakita|paikliin|gumawa ng|tulungan mo akong)\s/iu,
  }[language];
  return form.test(label) && !/\b(?:ba|bang)\b/iu.test(language === "tl" ? label : "");
}

export function isConversationControl(label: string) {
  return (["en", "ko", "tl"] as const).some(language =>
    replyLabels[language].includes(label) || isPreparationRequest(label, language));
}

export function canSuggestReply(label: string, language: PlanLanguage, reply: string, source: string) {
  if (isGapChoice(label, language)) return true;
  if (/[?？]$|(?:알려|말씀해)\s*주세요[.。]?$/u.test(lastSentence(reply))) return false;
  return preparationLabels[language].includes(label) ||
    (fitsLanguage(label, language, "chip") && groundedNumbers(label, source) && isPreparationRequest(label, language));
}

function groundedNumbers(label: string, source: string) {
  const known = new Set(source.match(/\d+(?:[.,]\d+)*/gu) ?? []);
  return (label.match(/\d+(?:[.,]\d+)*/gu) ?? []).every(n => known.has(n));
}

export function visibleIntakeReplies(labels: string[]) {
  // Older releases stored help questions on the assistant message. Keep the original transcript for attribution.
  return labels.filter(label => !/[?？]/u.test(label));
}

function lastSentence(reply: string) {
  return reply.replace(/[*_]/gu, "").trim().split(/(?<=[.!?。！？])\s+|\n/u).at(-1)?.trim() ?? "";
}

export function gapReply(reply: string, language: PlanLanguage): string | undefined {
  const question = lastSentence(reply);
  if (!/[?？]$/u.test(question)) return;
  const dates = { en: /^(?:what (?:exact |approximate )?(?:date|time|year|month|day)\b|when (?:did|was|were|is|are|will)\b)/iu,
    ko: /언제|몇\s*(?:월|일|년|시)|(?:날짜|시각)(?:와|과|가|를|는|는요|인가|였)/u,
    tl: /^(?:kailan|anong (?:petsa|oras|taon|buwan|araw)|ano ang (?:petsa|oras|taon|buwan|araw))\b/iu }[language];
  if (dates.test(question)) return gapLabels[language][0];
  const amounts = { en: /^how much\b/iu, ko: /얼마/u, tl: /^magkano\b/iu }[language];
  if (amounts.test(question)) return gapLabels[language][2];
}

// A repeated preposition marks both choices in expressions such as “by post or by courier”.
// Keep the wording the client saw even when the provider omitted its options array.
export function statedAlternatives(reply: string, language: PlanLanguage, source: string): string[] {
  const question = lastSentence(reply);
  const pattern = language === "en" ? /\b(by|via|in|on|at|from|through)\s+([\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})\s+or\s+(\1\s+[\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})[?？]$/iu :
    language === "tl" ? /\b(sa|gamit ang)\s+([\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})\s+o\s+(\1\s+[\p{L}\p{N}-]+(?:\s+[\p{L}\p{N}-]+){0,2})[?？]$/iu : undefined;
  const match = pattern?.exec(question);
  if (!match || !groundedNumbers(match[0], source)) return [];
  return [match[1] + " " + match[2], match[3]];
}

export function distinctReplies(labels: string[], language: PlanLanguage) {
  const [checkDate, , checkFirst] = gapLabels[language];
  return [...new Set(labels)].filter(label => label !== checkFirst || !labels.includes(checkDate));
}

export function offeredAnswers(reply: string, candidates: readonly string[], language: PlanLanguage, source: string): string[] {
  const last = lastSentence(reply);
  if (!/[?？]$/u.test(last)) return [];
  const yesNo = { en: ["Yes", "No"], ko: ["네", "아니요"], tl: ["Oo", "Hindi"] }[language];
  const polar = { en: /^(?:did|do|does|is|are|was|were|has|have|had|can|could|would|will)\b/iu,
    ko: /(?:나요|습니까|있어요|없어요|했어요|인가요)[?？]$/u,
    tl: /\b(?:ba|bang)\b/iu }[language];
  const wh = /\b(?:when|where|who|which|what|how|or|kailan|saan|sino|alin|ano|magkano|paano|o)\b|언제|어디|누가|누구|무엇|얼마|어떤|어떻게|또는|아니면/iu;
  if (polar.test(last) && !wh.test(last) && yesNo.every(label => candidates.includes(label))) return yesNo;
  const labels = candidates.filter(label => /^[\p{L}\p{N}][\p{L}\p{N} '’-]{0,39}$/u.test(label) &&
    last.toLowerCase().includes(label.toLowerCase()));
  if (labels.length < 2 || labels.length > 4 || new Set(labels).size !== labels.length) return [];
  const separator = "(?:,\\s*(?:(?:or|o|또는|아니면)\\s+)?|\\s+(?:or|o|또는|아니면)\\s+)";
  const menu = new RegExp("(?<![\\p{L}\\p{N}])" + labels.join(separator) + "(?![\\p{L}\\p{N}])", "iu");
  const grounded = labels.every(label => groundedNumbers(label, source));
  return grounded && /\b(?:or|o)\b|또는|아니면/iu.test(last) && menu.test(last) ? labels : [];
}
