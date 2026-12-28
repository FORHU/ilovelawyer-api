import { chooseFiling, type ConversationProposal, type Filing } from "./client-conversation-turn";
import type { ConversationFilingReview } from "../services/client-conversation-answer.service";

type Range = [number, number];
/** `inCase`: the file is on the open case already, so naming it again asks for no new permission. */
type Attachment = { id: string; name: string; inCase?: boolean };
/** `withheld`: the client asked to keep this out. `added`: they put the whole message on the case
 * themselves afterwards; `full` stays false then, as the reply was never copied with it. */
export type FilingScope = { version: 1; ranges: Range[]; documentIds: string[]; paused: boolean; full: boolean;
  withheld?: boolean; added?: boolean };
/** Why a message, or part of it, isn't on the case (#927). */
export type OffCaseReason = "general" | "private" | "unsure" | "partial";

// These are instructions addressed to intake. Merely discussing privacy law or private property
// does not withdraw the client's filing permission.
const exclusion = [
  /\b(?:do\s+not|don['’]?t|never|must\s+not|should(?:\s+not|n['’]t)|no\s+need\s+to)\s+(?:\w+\s+){0,2}(?:open|create|make|start|add|include|save|file|record|attach|use|store|put|mention|share)\b/iu,
  /\b(?:keep|leave|keep\s+out|exclude|omit|remove|withhold)\b(?:[^.!?;\n]|\.(?=\S)){0,100}\b(?:private|confidential|off\s+(?:the\s+)?record|out(?:side)?\b|(?:in|only)\s+(?:this\s+|the\s+)?chat|chat\s+only)/iu,
  /\b(?:this|that|part|detail|note|attachment|file|aside|conversation|information|reference)\s+(?:is\s+|stays?\s+|must\s+(?:remain|stay)\s+|should\s+(?:remain|stay)\s+)?(?:strictly\s+)?(?:private|confidential|out\s+of|off\s+the\s+record|chat.only)\b/iu,
  /\b(?:off[- ]the[- ]record|between (?:you and me|us)|for (?:our|this) (?:chat|conversation) only|chat only|no case (?:please|file|for)|exclude (?:this|the|my)|without (?:saving|filing|recording|adding))\b/iu,
  /비공개|기록하지|저장하지|공유하지|(?:사건|케이스|파일|기록|저장|포함|넣|남기|만들|첨부|추가)[^.!?;\n]{0,55}(?:지\s*마|지\s*말|빼\s*주|제외|없이)|(?:대화|채팅)(?:에|에서)?만/u,
  /\b(?:pribado\s+(?:ito|iyan|lang)|(?:panatilihin|manatili|itago)\b[^.!?;\n]{0,65}\b(?:pribado|chat|lihim)|huwag\b[^.!?;\n]{0,80}\b(?:isama|ilagay|gumawa|buksan|i-?save|i-?file|i-?record|itala|itabi|i-?attach|i-?share)|(?:sa\s+)?chat\s+(?:lang|lamang)|atin(?:g)?\s+lang)\b/iu,
];
const affirmative = [
  /(?:^|[\s,])(?:please\s+)?(?:add|save|file|include|record|put|attach|log)\s+(?:(?:this|that|my|the|it|to|in|only|also)\b|\S+\.\w+\b)/iu,
  /\b(?:open|start|create|prepare|make)\s+(?:an?\s+|my\s+|the\s+|new\s+|separate\s+){0,3}(?:case|file)\b/iu,
  /(?:사건|케이스|파일|기록)[^.!?;\n]{0,60}(?:추가|저장|넣어|기록해|포함|만들어|첨부)|(?:기록해|저장해|추가해)\s*주/u,
  /\b(?:isama|ilagay|idagdag|i-?save|i-?file|itala|i-?attach)\b[^.!?;\n]{0,100}\b(?:kaso|case|file|ito|iyon|ang)|\b(?:gumawa|magbukas)\b[^.!?;\n]{0,35}\b(?:kaso|case)/iu,
];
const separate = /\b(?:another|different|new|separate)\s+(?:case|file|matter|issue)\b|(?:다른|새로운|별도)\s*(?:사건|케이스)|\b(?:ibang|bagong|hiwalay na)\s+(?:kaso|case)\b/iu;
const hypothetical = /\b(?:hypothetical(?:ly)?|generally speaking|general question|for (?:a|my) (?:novel|class|assignment)|sample (?:case|scenario)|not (?:my|a real) (?:case|situation))\b|가정(?:해서|하면|적인)|일반적인\s*질문|kung\s+sakali\s+lang/iu;
// A greeting, generic help request or a file label alone gives no indication of whose matter it is.
const salutation = /^(?:hi(?: there)?|hello(?: there)?|hey|good (?:morning|afternoon|evening)|thanks?|thank you|can you help(?: me)?|안녕(?:하세요|하십니까)?|반갑습니다|감사합니다|도와주세요|kumusta(?: po)?|salamat(?: po)?|magandang (?:umaga|hapon|gabi)(?: po)?)[\s.!?。！？]*$/iu;
const bareUpload = /^(?:(?:here(?:['’]s| is)|this is|attached is|see|please see|I (?:have )?(?:attached|uploaded))\s+(?:an? |the |my )?(?:letter|document|file|attachment|receipt|notice)|(?:첨부(?:한|된)\s*)?(?:편지|자료|파일|서류)(?:입니다|이에요|예요|을?\s*첨부했습니다)|(?:ito|heto|narito)\s+(?:po\s+)?(?:ang\s+)?(?:liham|sulat|dokumento|file))[\s.!?。！？]*$/iu;
const imaginary = /\b(?:what if|suppose that|imagine (?:that|a|an)|for example)\b|만약|가령|예를\s*들어|\b(?:halimbawa|paano kung)\b/iu;
const persistent = /\b(?:from now on|this (?:entire |whole )?(?:conversation|chat)|everything (?:here|I say)|until I|rest of (?:this|our) (?:conversation|chat))\b|(?:이\s*(?:대화|채팅)\s*(?:전체|모두)|이제부터|앞으로|다시\s*말할\s*때까지)|\b(?:mula ngayon|buong (?:chat|usapan)|hanggang (?:sa|sabihin))\b/iu;
const resume = /\b(?:resume|restart|start|continue)\s+(?:saving|filing|recording)\b|\b(?:save|file|record)\s+(?:again|from now on)\b|(?:다시|이제부터)\s*(?:저장|기록|파일링)|\b(?:ituloy|ipagpatuloy)\s+(?:ang\s+)?(?:pag-?file|pagtatala|pag-?save)\b/iu;

const excludes = (s: string) => exclusion.some(rx => rx.test(s));
const affirms = (s: string) => affirmative.some(rx => rx.test(s));

/** The persisted scope contains offsets into the original, never a model paraphrase. */
export function filedContent(original: string, record: FilingScope): string {
  return record.ranges.map(([start, end]) => original.slice(start, end)).join("\n");
}

/** What the client wrote that isn't on the case, in their own words: the reverse of filedContent. */
export function leftOutContent(original: string, record: FilingScope): string {
  const starts = [0, ...record.ranges.map(([, end]) => end)], ends = [...record.ranges.map(([start]) => start), original.length];
  return starts.map((start, i) => original.slice(start, ends[i]).trim()).filter(Boolean).join("\n");
}

export function storedScope(value: unknown, text: string, ids: string[]): FilingScope | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const v = value as FilingScope;
  if (v.version !== 1 || typeof v.paused !== "boolean" || typeof v.full !== "boolean" || !Array.isArray(v.ranges) ||
      !v.ranges.every((r, i) => Array.isArray(r) && r.length === 2 && r.every(Number.isSafeInteger) &&
        r[0] >= (i ? v.ranges[i - 1][1] : 0) && r[0] < r[1] && r[1] <= text.length) ||
      !Array.isArray(v.documentIds) || !v.documentIds.every(id => ids.includes(id))) return null;
  return v;
}

type Passage = {
  record: FilingScope; text: string; documentIds: string[]; full: boolean;
  selected: Attachment[]; privateIds: Set<string>; destination?: ConversationFilingReview["destination"];
  destinationEvidence?: string;
  /** The review gave no usable decision (missing, malformed or misquoted), so nothing was filed. */
  undecided?: boolean;
};
export function filingPassage(original: string, attachments: Attachment[], paused = false, privateIds = new Set<string>()): Passage {
  const refusal = excludes(original);
  if (refusal && persistent.test(original)) paused = true;
  else if (!refusal && resume.test(original)) paused = false;
  const restricted = refusal || paused;
  let ranges: Range[] = [];
  if (original && !restricted) ranges = [[0, original.length]];
  else if (refusal && !paused) {
    // On mixed input, select only independently authorized clauses. An unmarked continuation or
    // the object of a negation can never become a source merely by following a full stop.
    const clauses = original.split(/(?<=[.!?。！？;])\s+|\r?\n+|,\s*(?=(?:but|however|separately|pero|ngunit|다만|하지만)\b)/iu);
    let cursor = 0;
    for (const clause of clauses) {
      const start = original.indexOf(clause, cursor);
      cursor = start + clause.length;
      if (!clause || excludes(clause) || !affirms(clause)) continue;
      const previous = ranges.at(-1);
      if (previous && original.slice(previous[1], start).trim() === "") previous[1] = cursor;
      else ranges.push([start, cursor]);
    }
  }
  const record: FilingScope = { version: 1, ranges, documentIds: [], paused, full: !restricted };
  const text = filedContent(original, record);
  record.documentIds = attachments.filter(doc => {
    if (restricted || privateIds.has(doc.id))
      return !!doc.name && text.toLowerCase().includes(doc.name.toLowerCase()) && affirms(text);
    return true;
  }).map(doc => doc.id);
  record.full &&= record.documentIds.length === attachments.length;
  if (restricted) record.withheld = true;
  return { record, text, documentIds: record.documentIds, full: record.full, selected: attachments, privateIds };
}

/** A second reading of the client's own request can narrow a deterministic approval. Check every
 * offset and attachment before storing it. Malformed, ambiguous, or missing decisions grant no write. */
export function reviewedFilingPassage(original: string, base: Passage, review?: ConversationFilingReview): Passage {
  const deny = (paused: boolean, destination: ConversationFilingReview["destination"] = "unfiled"): Passage => ({
    ...base, record: { version: 1, ranges: [], documentIds: [], full: false, paused }, text: "", documentIds: [], full: false, destination,
  });
  // A reader that was limiting the scope, however badly it quoted, may have seen a wish for privacy:
  // that is never put to a second reader who could widen it.
  const undecided = () => {
    if (base.record.withheld) return withheld(base.record.paused);
    const denied = deny(base.record.paused);
    const limited = review && review.passages !== "all" && !(Array.isArray(review.passages) && review.passages.length === 1 && review.passages[0] === original);
    return limited ? denied : { ...denied, undecided: true };
  };
  const withheld = (paused: boolean) => {
    const denied = deny(paused);
    return { ...denied, record: { ...denied.record, withheld: true } };
  };
  if (!review) return undecided();
  const hasEvidence = typeof review.evidence === "string" && !!review.evidence.trim() && original.includes(review.evidence);
  if (review.duration === "pause") return withheld(hasEvidence || base.record.paused);
  if (review.duration === "resume" && hasEvidence && !excludes(original)) {
    base = filingPassage(original, base.selected, false, base.privateIds);
  }
  if (review.destination === "unfiled") return hasEvidence || base.record.withheld ? withheld(base.record.paused) : deny(base.record.paused);
  if (review.destination === "general") return { ...(base.record.withheld ? withheld(base.record.paused) : deny(base.record.paused)), destination: "general" };
  if (base.record.paused) return withheld(true);
  if (original && !hasEvidence || !original && !base.selected.length) return undecided();
  let ranges = base.record.ranges;
  if (review.passages !== "all") {
    if (!Array.isArray(review.passages)) return undecided();
    ranges = [];
    const quotes: string[] = [];
    for (const item of review.passages) {
      if (typeof item !== "string" || !item.trim()) return undecided();
      // Some providers combine separate verbatim passages using line breaks. Store each
      // verified source range, preserving the original separators between approved ranges.
      quotes.push(...(original.includes(item) ? [item] : item.split(/\r?\n/u).map(line => line.trim()).filter(Boolean)));
    }
    for (const quote of quotes) {
      if (typeof quote !== "string" || !quote.trim()) return undecided();
      const start = original.indexOf(quote), end = start + quote.length;
      if (start === -1 || original.indexOf(quote, start + 1) !== -1 ||
          !base.record.ranges.some(([a,b]) => a <= start && end <= b)) return undecided();
      ranges.push([start, end]);
    }
    ranges.sort((a,b) => a[0] - b[0]);
    if (ranges.some((r,i) => i > 0 && ranges[i - 1][1] > r[0])) return undecided();
    const complete = ranges.length && !original.slice(0, ranges[0][0]).trim() && !original.slice(ranges.at(-1)![1]).trim() &&
      ranges.every(([start], i) => i === 0 || !original.slice(ranges[i - 1][1], start).trim());
    if (complete) ranges = [[0, original.length]];
  }
  if (!Array.isArray(review.documentIds) || review.documentIds.some(id => !base.selected.some(d => d.id === id)))
    return undecided();
  const whole = !original || ranges.length === 1 && ranges[0][0] === 0 && ranges[0][1] === original.length;
  const inCase = new Set(base.selected.filter(d => d.inCase).map(d => d.id));
  const documentIds = base.documentIds.filter(id => review.documentIds.includes(id) || base.full && whole && inCase.has(id));
  const full = base.full && whole && documentIds.length === base.selected.length;
  const record = { ...base.record, ranges, documentIds, full };
  const includedText = filedContent(original, record);
  const evidence = review.evidence?.trim() ?? "";
  const support = evidence && ranges.some(([start, end]) => original.slice(start, end).includes(evidence)) ? evidence :
    // A reader can quote the whole input for its decision. Keep only the approved portion as its support.
    evidence === original.trim() && ranges.length ? includedText : undefined;
  if (original && !support) return undecided();
  return { ...base, text: includedText, documentIds, record, full, destination: review.destination, destinationEvidence: support };
}

/** Why what the client wrote isn't on the case, or null when it all is. */
export function offCaseReason(turn: { filing: string; filedCaseId: string | null }, record: FilingScope | null, text: string): OffCaseReason | null {
  if (turn.filedCaseId) return record?.full === false && !record.added ? "partial" : null;
  // Turns from before the reason was kept: only the client's own words can show they asked.
  if (turn.filing !== "pending" && record?.withheld || turn.filing === "declined" && (record?.paused || excludes(text))) return "private";
  return turn.filing === "general" ? "general" : "unsure";
}

export function chooseScopedFiling(caseId: string | null, connection: ConversationProposal["connection"], scope: ReturnType<typeof filingPassage>): Filing {
  if (scope.destination === "general") return "general";
  if (scope.destination === "unfiled") return "declined";
  if (!scope.full && !scope.text && !scope.documentIds.length) return "declined";
  // The writer read a wish for privacy that no rule caught: "file this insurance claim for me" doesn't lift it.
  if (caseId && connection === "private" && !scope.record.withheld) return "declined";
  // Placed on the open case, "for example" or "what if he never pays?" is about that case (#927).
  const aboutCase = !!caseId && scope.destination === "current" && ["current", "personal", "general"].includes(connection);
  if ((hypothetical.test(scope.text) || imaginary.test(scope.text) && !aboutCase) && !affirms(scope.text)) return "general";
  if (!affirms(scope.text) && (salutation.test(scope.text) || bareUpload.test(scope.text) && !scope.documentIds.length)) return "general";
  if (caseId && separate.test(scope.text)) return "pending";
  if (scope.destination === "ask") return "pending";
  if (scope.destination === "candidate") return caseId ? "pending" : "candidate";
  if (scope.destination === "new" && caseId) return "pending";
  if (scope.destination === "current" && !caseId) return "candidate";
  if (scope.destination === "current" && connection !== "current" && !affirms(scope.text)) {
    if (connection === "private") return "declined";
    // The reviewer quoted the client's own words for this case. "general" (a goal, or a question such
    // as "is this small claims?") and "personal" (their own matter) don't dispute that (#927).
    return connection === "general" || connection === "personal" ? "current" : "pending";
  }
  if (scope.destination === "new" && !affirms(scope.text)) {
    const support = scope.destinationEvidence;
    if (!support || connection !== "personal" || salutation.test(support) || bareUpload.test(support) ||
        imaginary.test(support) || hypothetical.test(support)) return "candidate";
  }
  if (scope.destination === "new" || scope.destination === "current") return scope.destination;
  // Without a corroborating scope decision, an interpretation can hold a turn or keep it private.
  const proposed = chooseFiling(caseId, connection);
  return proposed === "current" || proposed === "new" ? "candidate" : proposed;
}

/** A related-turn suggestion needs an identifying phrase in the latest client's words as well.
 * The file's source is always the earlier client's eligible passage. */
export function refersToEarlierPassage(latest: string, earlier: string, names: string[], alternatives: string[] = []) {
  const normalized = latest.toLocaleLowerCase();
  const other = alternatives.map(s => s.toLocaleLowerCase());
  const identifies = (phrase: string) => normalized.includes(phrase) && !other.some(candidate => candidate.includes(phrase));
  if (names.some(name => name && identifies(name.toLocaleLowerCase()))) return true;
  const stop = new Set(["about","after","also","before","case","could","file","from","have","here","issue","matter","only","please","that","their","them","there","these","they","this","time","want","were","when","with","would","the","was"]);
  return (earlier.toLocaleLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []).some(word => !stop.has(word) && identifies(word));
}
