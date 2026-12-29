import { siteDay } from "./client-site-day";
/**
 * ClientIntakeSvc's pure half: the prompt the AI sees, and parsing its reply into a CaseIntake
 * with every source resolved to a real message or document — anything that doesn't resolve is
 * dropped, never guessed at. Kept pure (no Prisma, no Chat Wonder call) so test/client-intake.spec.ts
 * can exercise it directly.
 *
 * Documents are cited the same way the lawyer-side AI panels do (case-document-handles.ts):
 * short handles (D1, D2, …) instead of raw ids, because a model garbles a 36-character id often
 * enough that most citations stopped matching. Messages get the same treatment here (M1, M2, …).
 */
import crypto from "crypto";
import { docsForPrompt, documentHandles, excerptsWithHandles, resolveDocumentRef } from "./case-document-handles";
import type { CaseIntake, IntakeEvent, IntakeFormFields, IntakeItem, IntakePerson, IntakeSource, IntakeStoryLine } from "../types/client-intake";
import { CLIENT_STORY_MAX_LENGTH } from "../constants/client-case.constants";
import { UK_JURISDICTIONS } from "../types/client-handoff";
import { CASE_FACT_WORDING, currentTerms, rewordingOf } from "./intake-money";
import { LANGUAGE_NAME, fitsLanguage, languageOf, ukPlaceChipOf, type PlanLanguage } from "./client-questions-plan";
import type { TenantCode } from "../types/tenant-code";
import type { Passage } from "./case-document-excerpts";
import { containsSourceQuote } from "./intake-document-provenance";
import { isPersonName, isRecording, nameForPrompt } from "./recording";
import { FORM_NOTE_HANDLE, formNoteSource, formNoteText, isFormNote, isFormParty, accountId } from "./intake-form-note";

export interface IntakeMessageInput {
  id: string;
  role: "user" | "ai";
  text: string;
  at: Date;
}

export function sourceSentences(text: string): string[] {
  return text.trim().split(/(?<=[.!?。！？])\s+|[\r\n]+/u).filter(Boolean);
}

/** A source citation proves who said something. A question to the intake assistant or
 * a standalone preface to a correction is not an event in the underlying dispute. */
export function isIntakeAside(text: string): boolean {
  const sentences = sourceSentences(text);
  return sentences.length > 0 && sentences.every(isConversationSentence);
}

function isConversationSentence(text: string): boolean {
  const clause = text.trim().replace(/^[\x60“"]|[\x60”"]$/gu, "").trim();
  const question = /^(?:can|could|may|should|how (?:can|do)|where (?:can|do)) (?:i|we)\b|^(?:puwede|pwede|maaari|paano)\b/iu.test(clause)
    || /(?:될까요|할까요|있나요|되나요|어떻게\s*(?:해요|하나요))[?？]?$/u.test(clause);
  if (question && /(?:\bupload|\battach|\badd\b|\bsave\b|\bresume\b|\bi-upload|\bi-attach|\bmag-upload|올려|올리|첨부|업로드|저장)/iu.test(clause)) return true;
  // A standalone announcement that the speaker is correcting their account carries no case event.
  if (/^(?:(?:after (?:checking|reviewing) (?:my |the )?[\p{L} -]+,? )?I(?: am|'m|’m) correcting (?:my (?:earlier |previous )?(?:statement|answer)|what I said)|(?:[가-힣 ]{1,40}(?:을|를)\s*(?:다시\s*)?(?:보고|확인하고|확인한 뒤)\s*)?(?:앞서\s*말한\s*내용을\s*)?정정(?:합니다|할게요)|(?:matapos (?:tingnan|basahin) ang [\p{L} -]+,? )?itatama ko ang (?:nauna kong )?(?:sinabi|sagot)(?: ko)?)[.!。]?$/iu.test(clause)) return true;
  return /^(?:(?:I (?:re)?checked|I (?:re)?read|I looked (?:again )?at) (?:the |my |our )?(?:lease|contract|text|message|document)s?(?: again)?|(?:제가\s*)?(?:계약서|문자|서류)(?:를|을)?\s*(?:다시\s*)?(?:확인했(?:어요|습니다)|봤어요)|(?:Tiningnan|Binasa) ko (?:ulit )?ang (?:kontrata|mensahe|dokumento))[.!。]?$/iu.test(clause);
}

export function incidentTownInstruction(uk: boolean, numbered = false): string {
  const citation = numbered ? '"sentence":1' : '"evidence":"verbatim passage connecting the place to this dispute"';
  return `incidentTown: return [] if the location of the dispute is uncertain, negated or more than one place is plausible. Otherwise return a single-element array containing {"text":"town, city or local area exactly as named",${citation},"sources":["M1"]${uk ? ',"ukJurisdiction":null' : ''}}. ${numbered ? "Set sentence to the number printed before the client's sentence identifying the location. " : ""}Cite the client's own account of the event or the property, workplace or transaction in dispute. A home address, mailing address or travel destination alone does not establish this. If their latest message explicitly corrects the incident location, include correctionQuote containing their exact statement of that correction.${uk ? ' Set ukJurisdiction to "England and Wales", "Scotland" or "Northern Ireland" when the client names that part of the UK or the location in context establishes it (Glasgow is in Scotland). When the client names only the part of the UK ("Scotland"), return it as text with ukJurisdiction set.' : ' Also set "region" to the province, region or first-level division the client names for that place, exactly as named (for example "Rizal", "Metro Manila", "Gyeonggi-do" or "서울특별시"), or null when they name none.'}`;
}

/** The AI asked where the case is: a reply naming one part of the UK answers it. */
const ASKS_PLACE = /\b(?:part of the uk|where in the uk|which part|which country|scotland|england|wales|northern ireland|where (?:is|was|are|were|did|does|do)|what (?:town|city|area))\b/iu;

/** #928: the part of the UK the client gave in a reply ("Scotland", "It's in Glasgow"), the latest
 * one. Only a reply to the AI asking where, or a reply that is only the place, counts: a place named
 * in passing ("my sister lives in England") says nothing about the case. */
export function answeredUkRegion(messages: IntakeMessageInput[]): (typeof UK_JURISDICTIONS)[number] | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "user") continue;
    const region = ukPlaceChipOf(message.text);
    if (!region) continue;
    const asked = messages.slice(0, i).reverse().find((m) => m.role === "ai");
    if (message.text.trim().split(/\s+/u).length <= 4 || (asked && ASKS_PLACE.test(asked.text) && message.text.trim().split(/\s+/u).length <= 25)) {
      return UK_JURISDICTIONS.find((r) => r === region) ?? null;
    }
  }
  return null;
}

/** Korea's first-level divisions, as written in a town ("서울특별시 강남구", "Suwon, Gyeonggi-do"). */
const KR_DIVISIONS = /서울특별시|서울|부산광역시|부산|대구광역시|대구|인천광역시|인천|광주광역시|대전광역시|대전|울산광역시|울산|세종특별자치시|세종|경기도|경기|강원특별자치도|강원도|강원|충청북도|충북|충청남도|충남|전북특별자치도|전라북도|전북|전라남도|전남|경상북도|경북|경상남도|경남|제주특별자치도|제주도|제주|\b(?:Seoul|Busan|Daegu|Incheon|Gwangju|Daejeon|Ulsan|Sejong|Gyeonggi(?:-do)?|Gangwon(?:-do)?|(?:North|South) (?:Chungcheong|Jeolla|Gyeongsang)|Chungcheong(?:buk|nam)-do|Jeolla(?:buk|nam)-do|Gyeongsang(?:buk|nam)-do|Jeju(?:-do)?)\b/u;
const PH_REGIONS = /\b(?:Metro Manila|National Capital Region|NCR|CALABARZON|MIMAROPA|Central Luzon|Cordillera|BARMM|SOCCSKSARGEN|Caraga|Bicol|Ilocos|Cagayan Valley|Western Visayas|Central Visayas|Eastern Visayas|Zamboanga Peninsula|Northern Mindanao|Davao Region)\b/iu;

/** #928: the region the client gave for the place, apart from the town, off the UK site: the one the
 * AI read, when the client's cited words say it; else one the town itself names ("Antipolo City,
 * Rizal" is in Rizal, "서울특별시 강남구" in 서울특별시). Null when nothing names one. */
export function statedRegion(read: string, town: string, said: string[]): string | null {
  const says = (name: string) => said.some((text) => /[가-힣]/u.test(name)
    ? text.includes(name.replace(/(?:특별자치시|특별자치도|특별시|광역시|도)$/u, ""))
    : new RegExp(`(?<![\\p{L}\\p{M}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}])`, "iu").test(text));
  if (read && isLocalityName(read) && read.toLowerCase() !== town.toLowerCase() && says(read)) return read;
  const parts = town.split(/,\s*/u);
  if (parts.length > 1) return parts.at(-1)!;
  const named = KR_DIVISIONS.exec(town)?.[0] ?? PH_REGIONS.exec(town)?.[0];
  if (named) return named;
  if (read && isLocalityName(read) && read.toLowerCase() === town.toLowerCase() && (KR_DIVISIONS.test(read) || PH_REGIONS.test(read))) return read;
  return null;
}

export interface IntakeDocumentInput {
  id: string;
  name: string;
  mimeType?: string | null;
  extractionRevision?: string | null;
  passages?: (Passage & { handle: string })[];
  /** The client's note on it (the evidence step), opened; shown beside its name. */
  note?: string | null;
  /** The question asked about it when it was added, and the answer the client tapped (B4). */
  answered?: { question: string; answer: string } | null;
}

/** What the client said about a document, beside its name in the prompt: their note, and their
 * answer to the question asked about it. */
export function documentRemarks(d: IntakeDocumentInput | undefined): string {
  if (!d) return "";
  const note = d.note ? ` (the client's note: ${d.note})` : "";
  const answered = d.answered ? ` (asked "${d.answered.question}", the client answered: ${d.answered.answer})` : "";
  return note + answered;
}

/** M1…Mn in the order given, same idiom as documentHandles. */
function messageHandles(messages: IntakeMessageInput[]): Map<string, IntakeMessageInput> {
  return new Map(messages.map((m, i) => [`M${i + 1}`, m]));
}

function resolveMessageRef(raw: string, messages: IntakeMessageInput[]): string | null {
  const value = raw.trim().replace(/^\[|\]$/g, "").trim();
  const handle = /^m(\d+)$/i.exec(value);
  if (!handle) return null;
  const byHandle = [...messageHandles(messages)].find(([h]) => h.toLowerCase() === `m${handle[1]}`.toLowerCase());
  return byHandle?.[1].id ?? null;
}

const MAX_MESSAGES = 60;
const MAX_MESSAGE_CHARS = 1500;

/** "Here's your story so far" shows at most this many lines. */
export const STORY_SO_FAR_MAX = 5;
/** A story line longer than this isn't a line the screen can show; it's dropped, not cut, so its
 * bold markers never come apart. */
const STORY_LINE_MAX_CHARS = 300;
/** A suggested case title, cut at a word beyond this. */
export const SUGGESTED_TITLE_MAX = 80;
/** At most this many suggested case areas. */
const SUGGESTED_AREAS_MAX = 2;

/** Cuts `text` at a word to at most `max` characters. */
function cutAtWord(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > 0 ? cut.slice(0, lastSpace) : cut).trim();
}

/** The placeholder title a case made from a story starts with (ClientStorySvc), until the
 * extraction suggests a better one: the story's first sentence, cut at a word. */
export function storyTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "New case";
  const sentence = flat.match(/^.+?[.!?。](?=\s|$)/)?.[0] ?? flat;
  if (sentence.length <= SUGGESTED_TITLE_MAX) return sentence.replace(/[.!?。]$/, "");
  return cutAtWord(sentence, SUGGESTED_TITLE_MAX);
}

/** The case still has the details it was made with from a story (ClientStorySvc): its only area
 * is `otherCode` and its title is still the one cut from the client's first message. Only then may
 * the AI's suggested title and areas replace them, so nothing the client chose or edited is ever
 * overwritten. A case made any other way (the form, the chat's first message) has a different
 * title from the start, so it never matches. */
export function hasStoryPlaceholderDetails(caseDetails: { title: string; caseAreaCodes: string[] }, firstMessage: string | null, otherCode: string): boolean {
  return (
    firstMessage !== null &&
    caseDetails.title === storyTitle(firstMessage) &&
    caseDetails.caseAreaCodes.length === 1 &&
    caseDetails.caseAreaCodes[0] === otherCode
  );
}

/** The deterministic part of `people`: the parties the client entered on the case form.
 * CASE_DETAILS-sourced, never asked of the AI — see the contract's note on why: a form field is
 * already client-confirmed, so there's nothing to extract and nothing to get wrong. */
export function caseDetailsPeople(parties: { name: string; designation: string; intakeToolDraft?: boolean | null }[], sourced: IntakePerson[] = []): { name: string; role: string }[] {
  return parties.filter(p => {
    if (p.intakeToolDraft) return false;
    if (p.intakeToolDraft !== null) return true;
    // Historical rows lack provenance. Keep them unless the same name has one
    // different, transcript-sourced role and no corroboration for the old role.
    const named = sourced.filter(person => person.name.toLowerCase() === p.name.toLowerCase());
    return !named.length || named.some(person => participantKind(person) === participantKind({ role: p.designation })) ||
      !named.every(person => person.sources.some(s => s.kind === "CLIENT"));
  }).map((p) => ({ name: p.name, role: p.designation }));
}

export function participantKind(person: Pick<IntakePerson, "kind" | "role">): NonNullable<IntakePerson["kind"]> {
  if (person.kind) return person.kind;
  if (/^(?:the )?(?:opposing party|opponent|other side)$/i.test(person.role)) return "opponent";
  if (person.role.toLowerCase() === "other") return "other";
  // Older files stored a witness label without a structured kind.
  if (/witness|목격자|증인/i.test(person.role)) return "witness";
  return "unknown";
}

/** Legal-form words that don't make a company a different company. Compared as whole words after
 * punctuation is gone, so "Co., Ltd." and "co ltd" both reduce to nothing. */
const LEGAL_FORMS = new Set([
  "co", "company", "ltd", "limited", "inc", "incorporated", "corp", "corporation", "llc", "plc", "llp", "lp", "gmbh", "ag", "sa", "bv", "pty",
  "주식회사", "유한회사", "유한책임회사", "합자회사", "합명회사",
]);
/** Korean marks written against the name: (주) ㈜ (유) ㈲. */
const KOREAN_COMPANY_MARKS = /\(\s*(?:주|유|합)\s*\)|[㈜㈲㈾]/gu;

/** A name with what varies between documents taken out, for comparing only (never shown): case,
 * width, punctuation, spacing and legal forms. "Hanbit Logistics Co., Ltd.", "(주)Hanbit Logistics"
 * and "hanbit logistics" all give "hanbit logistics". A name that is only a legal form is kept. */
export function normaliseEntityName(name: string): string {
  const words = name.normalize("NFKC").toLowerCase().replace(KOREAN_COMPANY_MARKS, " ").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const kept = words.filter((w) => !LEGAL_FORMS.has(w));
  return (kept.length > 0 ? kept : words).join(" ");
}

/** The same person or company: the normalised names match and neither is a client where the other
 * is an opponent (or any other two different known kinds). */
export function isSameEntity(a: Pick<IntakePerson, "name" | "kind" | "role">, b: Pick<IntakePerson, "name" | "kind" | "role">): boolean {
  const name = normaliseEntityName(a.name);
  if (!name || name !== normaliseEntityName(b.name)) return false;
  const [ka, kb] = [participantKind(a), participantKind(b)];
  return ka === kb || ka === "unknown" || kb === "unknown";
}

/** List each person or company once. Of two spellings the fuller name is kept ("… Co., Ltd." beats
 * "…"), the distinct roles are joined, and every source is kept. Doesn't change its input. */
export function mergeSameEntities<T extends IntakePerson>(people: T[]): T[] {
  const kept: T[] = [];
  for (const p of people) {
    const twin = kept.find((k) => isSameEntity(k, p));
    if (!twin) {
      kept.push({ ...p, sources: [...p.sources] });
      continue;
    }
    if (p.name.trim().length > twin.name.trim().length) twin.name = p.name;
    const roles = [twin.role, p.role].map((r) => r.trim()).filter((r, i, all) => r && all.findIndex((o) => o.toLowerCase() === r.toLowerCase()) === i);
    const longest = roles.reduce((best, r) => (r.length > best.length ? r : best), "");
    // A role that only adds to the other ("employer" / "employer named in the contract") stays as the fuller one.
    twin.role = roles.length > 1 && !roles.every((r) => longest.toLowerCase().includes(r.toLowerCase())) ? roles.join("; ") : longest;
    twin.text = twin.role;
    if (!twin.kind || twin.kind === "unknown") twin.kind = p.kind ?? twin.kind;
    const known = new Set(twin.sources.map((s) => JSON.stringify(s)));
    for (const s of p.sources) if (!known.has(JSON.stringify(s))) twin.sources.push(s);
  }
  return kept;
}

/** Combine the case-form and sourced description of one participant. A shared name alone is
 * insufficient when the speaker, a witness or another party has a different role. */
export function mergeCaseParticipants(people: IntakePerson[]): IntakePerson[] {
  // A person the client only wrote about in the form's note is sourced, unlike one entered as a party.
  const formOnly = (p: IntakePerson) => p.sources.length > 0 && p.sources.every(isFormParty);
  const name = (p: IntakePerson) => normaliseEntityName(p.name);
  const result = people.slice();
  for (const form of people.filter(formOnly)) {
    const matches = result.filter(p => !formOnly(p) && name(p) === name(form) && participantKind(p) === participantKind(form));
    if (matches.length !== 1) continue;
    const person = matches[0]!;
    const index = result.indexOf(person);
    // Being entered as a party and being named in the form's note are separate: either can be edited away.
    result[index] = person.sources.some(isFormParty) ? person : { ...person, sources: [...person.sources, ...form.sources] };
    result.splice(result.indexOf(form), 1);
  }
  return result;
}

/** A literal first-person introduction rules out filing the speaker as their own opponent.
 * A helper can also introduce themselves, so this alone doesn't assign the client's role. */
export function introducesSelf(text: string, name: string): boolean {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const ownWords = text.replace(/“[^”]*”|"[^"]*"|「[^」]*」|‘[^’]*’/gu, " ");
  const firstPerson = "(?:저는|나는|제가|제 이름은|내 이름은)";
  const role = "(?:(?:세입자|임차인|집주인|임대인|직원|근로자|신청인|의뢰인|보호자)\\s+)?";
  const called = "(?:이?라고\\s*(?:합니다|해요))";
  return new RegExp(`(?:^|[.!?,;，。！？\\n])\\s*(?:(?:I['’]m|I am|my name is|ako(?: po)? si|ang pangalan ko ay)\\s+${literal}|${firstPerson}\\s*${role}${literal}(?:입니다|이에요|예요|${called})|${literal}${called})(?=$|[\\s.,!?。！？])`, "iu").test(ownWords);
}

/** #157: the ticket's named field groups, derived from data ClientIntakeSvc already has — not a
 * second AI call. parties/typeOfAction/venue are the deterministic case-creation form data (never
 * guessed); witnesses/timeline/clientGoals/relationship/roleAndTerms/reasonGiven are the already-
 * extracted people/timeline/goals/relationship/roleAndTerms/reasonGiven, split out and relabeled
 * for the question-loop UI. relationship/roleAndTerms/reasonGiven are generic across practice
 * areas (not employment-specific), per the ticket's screenshot: e.g. "tenant and landlord" /
 * "contract value and deliverables" / "the reason the other side gave" read just as naturally for
 * a housing or contract case as for a dismissal. */
/** A family member, a doctor or a clinic: someone the story is about, or who treated someone, but
 * not on a side of the dispute. Read from the role, and for a clinic from the name as well. */
const FAMILY = /\b(?:son|daughter|child|children|kid|baby|infant|toddler|grand(?:son|daughter|child|mother|father|parent)|wife|husband|spouse|fianc[eé]e?|mother|mum|mom|father|dad|brother|sister|sibling|aunt|uncle|nephew|niece|cousin|relative|family(?: member)?|in-law|anak|asawa|nanay|tatay|kapatid|lola|lolo|pamangkin|pinsan|tito|tita)s?\b|아들|딸|자녀|아기|남편|아내|배우자|어머니|아버지|엄마|아빠|부모|형제|자매|누나|언니|오빠|여동생|남동생|할머니|할아버지|손자|손녀|가족|친척/iu;
const MEDICAL = /\b(?:doctors?|dr|gps?|general practi(?:ce|tioner)|physicians?|psychiatr\w*|psycholog\w*|therapists?|nurses?|surgeons?|paediatrician|pediatrician|dentists?|medical|clinics?|hospitals?|health (?:cent(?:re|er)|board)|doktor|ospital|klinika|nars)\b|의사|병원|의원|클리닉|정신과|정신건강의학과|한의원|치과|간호사|보건소/iu;
/** Words that put someone on a side even when they are family or a clinic ("my brother, the borrower"). */
const ON_A_SIDE = /\b(?:landlord|landlady|letting|agent|employer|opposing|opponent|other side|defendant|respondent|borrower|debtor|lender|creditor|seller|buyer|contractor|accused|harasser|negligen\w*|may-ari|amo|kalaban|umutang|nangutang)\b|집주인|임대인|고용주|사업주|상대방|피고|피신청인|가해자|채무자|채권자/iu;
/** "the client's son", "son of the tenant": someone else's relative, never the client themselves. */
const SOMEONE_ELSES = /(?:['’]s\s+\S+|\bof (?:the|my|our) (?:client|tenant|speaker|employee|claimant)|(?:의뢰인|세입자|임차인|신청인)의|\bng (?:kliyente|nangungupahan))/iu;

/** Whether `person` is a relative, a doctor or a clinic who isn't on a side by what the source says. */
export function isNonPartyRelation(person: Pick<IntakePerson, "name" | "role">): boolean {
  if (ON_A_SIDE.test(person.role)) return false;
  return FAMILY.test(person.role) || MEDICAL.test(person.role) || MEDICAL.test(person.name);
}

/** #928: a child, relative, doctor or clinic is never a party unless a source puts them on a side.
 * One the AI left unknown becomes "other". One it called the other side stays there only when
 * nobody else is, as a clinic can be the other side in its own case. The client's relative, read
 * as the client ("the client's son"), is "other" too: the client is found by withClient. Doesn't
 * change its input. */
export function withoutNonParties<T extends IntakePerson>(people: T[]): T[] {
  const relation = (p: T) => isNonPartyRelation(p);
  const otherSide = people.filter((p) => participantKind(p) === "opponent" && !relation(p));
  return people.map((p) => {
    const kind = participantKind(p);
    if (!relation(p)) return p;
    if (kind === "unknown" || (kind === "opponent" && otherSide.length > 0)) return { ...p, kind: "other" as const };
    if (kind === "client" && SOMEONE_ELSES.test(p.role) && FAMILY.test(p.role)) return { ...p, kind: "other" as const };
    return p;
  });
}

/** Case draft > Parties: the client and the people or organisations on a side of the dispute, once
 * each. Witnesses and others (a relative, a doctor, the other side's staff) are People, not Parties. */
export function partiesOf<T extends IntakePerson>(people: T[]): T[] {
  return mergeSameEntities(withoutNonParties(people).filter((p) => ["client", "opponent", "unknown"].includes(participantKind(p))));
}

export function deriveFormFields(input: {
  people: IntakePerson[];
  timeline: IntakeEvent[];
  goals: IntakeItem[];
  relationship: IntakeItem[];
  roleAndTerms: IntakeItem[];
  reasonGiven: IntakeItem[];
  currentStatus?: IntakeItem[];
  typeOfAction: string[];
  venue: string | null;
}): IntakeFormFields {
  const parties = partiesOf(input.people);
  const clientNames = new Set(input.people.filter((p) => participantKind(p) === "client").map((p) => normaliseEntityName(p.name)));
  const opponents = mergeSameEntities(input.people.filter((p) => participantKind(p) === "opponent" && !clientNames.has(normaliseEntityName(p.name))));
  const witnesses = mergeSameEntities(input.people.filter((p) => participantKind(p) === "witness"));
  const missing: IntakeFormFields["missing"] = [];
  if (!opponents.length) missing.push("parties");
  if (!witnesses.length) missing.push("witnesses");
  if (!input.typeOfAction.length) missing.push("typeOfAction");
  if (!input.venue) missing.push("venue");
  if (!input.timeline.length) missing.push("timeline");
  if (!input.goals.length) missing.push("clientGoals");
  if (!input.relationship.length) missing.push("relationship");
  if (!input.roleAndTerms.length) missing.push("roleAndTerms");
  if (!input.reasonGiven.length) missing.push("reasonGiven");
  return {
    opponents,
    parties,
    witnesses,
    typeOfAction: input.typeOfAction,
    venue: input.venue,
    timeline: input.timeline,
    clientGoals: input.goals,
    relationship: input.relationship,
    roleAndTerms: input.roleAndTerms,
    reasonGiven: input.reasonGiven,
    currentStatus: input.currentStatus ?? [],
    missing,
  };
}

/** What the client already answered on the case-creation form — shared between
 * ClientIntakeSvc's extraction prompt (buildIntakePrompt below) and IntakeChatSvc's conversational
 * grounding (sent to chat-wonder as part of document_context), so a client never has to repeat a
 * wizard answer to the chat itself. Same wording in both places by construction, not by convention.
 *
 * `ukCase` false (a client case on another site, e.g. KR) leaves out the "Part of the UK" line: it
 * would only ever read "not set" there, which the UK intake treats as a question still to ask. */
export function caseDetailsBlock(
  caseDetails: { title: string; caseAreas: string[]; ukJurisdiction: string | null; outsideUk?: boolean; where: string | null; side: string | null; notes: string | null },
  parties: { name: string; designation: string }[],
  ukCase = true,
): string {
  const partOfUk = ukCase ? `\nPart of the UK: ${caseDetails.ukJurisdiction ?? (caseDetails.outsideUk ? "outside the UK (the client said so)" : "not set")}` : "";
  return `Known case details (already confirmed by the client, do not repeat them as new facts):
Title: ${caseDetails.title}
Type of problem: ${caseDetails.caseAreas.join(", ") || "not set"}${partOfUk}
Town or city: ${caseDetails.where ?? "not set"}
The client is: ${caseDetails.side === "CLAIMANT" ? "bringing the complaint" : caseDetails.side === "RESPONDENT" ? "responding to one" : "not set"}
The client's note: ${caseDetails.notes || "none"}
People already named on the case form (don't list these again under "people" unless the conversation adds new detail about them that isn't on the form): ${parties.map((p) => `${p.name} (${p.designation})`).join(", ") || "none"}`;
}

/** Jev's own independent readiness check (lawyer-readiness-jev.ts) already decides, every turn,
 * whether each must-have is covered — the same verdict the client's own readiness checklist UI
 * shows. Feeding that verdict back into chat-wonder's context turns "is this already answered"
 * from the model re-deriving it by re-reading raw chat text (unreliable over a long conversation)
 * into a lookup against ground truth it's explicitly told to trust.
 *
 * Lists both sides, not just what's confirmed: a live bug (2026-11-03) showed the model treating
 * a case as finished in prose ("ready for a solicitor to review") while an independent-check
 * must-have was still unmet, and never asking for it — surfacing only the confirmed half gave it
 * nothing telling it to keep pursuing the rest. Empty string when there's nothing to say either
 * way (nothing confirmed and nothing outstanding — i.e. no criteria at all, such as Jev disabled),
 * not an empty-looking block. */
export function readinessBlock(criteria: { label: string; met: boolean }[]): string {
  const met = criteria.filter((c) => c.met).map((c) => `- ${c.label}`);
  const open = criteria.filter((c) => !c.met).map((c) => `- ${c.label}`);
  if (!met.length && !open.length) return "";
  const parts: string[] = [];
  if (met.length) {
    parts.push(`Already confirmed in the case — do not ask about these again. A client correction can change them:\n${met.join("\n")}`);
  }
  if (open.length) {
    parts.push(
      `Still open in the case. Check these against the latest message, earlier answers and document excerpts. Answer the client first and respect a pause. On an ordinary turn, ask one remaining question in their language, prioritising place, the other side, events and the desired outcome. Skip anything already supplied, unknown to the client or deferred. Then use the outstanding case-specific questions. Only claim readiness after the readiness check passes:\n${open.join("\n")}`,
    );
  }
  return parts.join("\n\n");
}

export function intakeFacts(intake: CaseIntake) {
  const fields = intake.formFields;
  const texts = (items: IntakeItem[] | undefined) => items?.map((item) => item.text);
  const claims = [...intake.people, ...intake.timeline, ...intake.facts, ...intake.goals, ...intake.deadlines, ...intake.conflicts,
    ...(fields.relationship ?? []), ...(fields.roleAndTerms ?? []), ...(fields.reasonGiven ?? []), ...(fields.currentStatus ?? []),
    ...(fields.incidentTown ? [fields.incidentTown] : [])];
  const participants = new Map(intake.people.map(p => [p.id, { name: p.name, kind: participantKind(p) }]));
  return {
    snapshotStatus: intake.status, generatedAt: intake.generatedAt,
    provenance: claims.filter(c => c.sources?.length).map(c => ({
      claim: "description" in c ? c.description : "name" in c && "role" in c ? `${c.name} · ${c.role}` : c.text,
      ...(participants.has(c.id) && { participant: participants.get(c.id) }),
      sources: c.sources.map(s => ({ author: s.kind, ...(accountId(s) && { messageId: accountId(s)! }),
        ...(s.documentId && { documentId: s.documentId, name: s.documentName, page: s.page,
          extractionRevision: s.extractionRevision, chunkIds: s.chunkIds }), ...(s.quote && { quote: s.quote }) })),
    })),
    people: intake.people.map(({ name, role, kind }) => ({ name, role, kind })),
    opponents: fields.opponents?.map((p) => p.name), witnesses: fields.witnesses?.map(p => p.name), incidentTown: fields.incidentTown?.text,
    venue: fields.venue, relationship: texts(fields.relationship), terms: texts(fields.roleAndTerms),
    reasonGiven: texts(fields.reasonGiven), status: texts(fields.currentStatus), timeline: texts(intake.timeline), facts: texts(intake.facts),
    goals: texts(intake.goals), deadlines: texts(intake.deadlines), conflicts: intake.conflicts?.map((c) => c.description),
    possibleNextDetails: intake.missing?.map((gap) => gap.question),
  };
}

export const INTAKE_FILE_TAG = "[intake file]";

export function buildIntakePrompt(input: {
  tenantCode?: string;
  /** `caseAreas` are the case areas' names. */
  caseDetails: { title: string; caseAreas: string[]; ukJurisdiction: string | null; outsideUk?: boolean; where: string | null; side: string | null; notes: string | null };
  parties: { name: string; designation: string }[];
  messages: IntakeMessageInput[];
  documents: IntakeDocumentInput[];
  attachedDocumentCount?: number;
  documentExcerpts: string;
  today: string;
  /** The one language every client-visible field is written in: the language chosen in the app.
   * Without it, the language of the client's first message. */
  language?: PlanLanguage;
  /** Set while the case still has its story placeholders (hasStoryPlaceholderDetails): the site's
   * case areas to suggest from, which also asks for a suggested title. */
  suggestFrom?: { code: string; name: string }[];
  /** Asks for the suggested title in this language as well. */
  titleAlsoIn?: "en" | "ko";
}): string {
  const msgs = input.messages.slice(-MAX_MESSAGES);
  // Named, not left to the model: "the client's language" alone has been read as Spanish.
  const firstClientText = input.messages.find((m) => m.role === "user")?.text ?? formNoteText(input.caseDetails.notes);
  const formNote = formNoteText(input.caseDetails.notes) ? input.caseDetails.notes!.trim() : null;
  const language = LANGUAGE_NAME[input.language ?? languageOf(firstClientText, input.tenantCode as TenantCode | undefined)];
  const msgHandles = messageHandles(msgs);
  // The client's first message is where they told what happened (a whole story, on the story-first
  // way in), so it's given in full; later ones are cut.
  const firstId = msgs.find((m) => m.role === "user")?.id;
  const chatLines = [...msgHandles]
    .map(([handle, m]) => {
      const text = m.text.slice(0, m.id === firstId ? CLIENT_STORY_MAX_LENGTH : MAX_MESSAGE_CHARS);
      const index = m.role === "user" ? sourceSentences(text).map((s, i) => `[${i + 1}] ${s.slice(0, 24)}`).join(" | ") : "";
      return `${handle} (${siteDay(m.at, input.tenantCode)}, ${m.role === "user" ? "client" : "AI"}): ${text}${index ? `\nSentence starts in ${handle}: ${index}` : ""}`;
    })
    .join("\n\n");
  const formNoteBlock = formNote ? `
The client's case form (${FORM_NOTE_HANDLE}). The client's own account, written before the conversation, and evidence like their messages. "What happened:" and "What I want:" are the form's headings, not the client's words:
${formNote}
` : "";
  const suggest = input.suggestFrom?.length ? input.suggestFrom : null;
  const suggestInstructions = suggest
    ? `
- suggestedTitle: a short, neutral title for this case in ${language}, at most ${SUGGESTED_TITLE_MAX} characters, saying what the problem is (e.g. "Dismissed without notice and owed wages"). Omit names, specific amounts, dates and legal conclusions.${input.titleAlsoIn ? `
- suggestedTitleAlso: the same title in ${LANGUAGE_NAME[input.titleAlsoIn]}, the one field not in ${language}.` : ""}
- suggestedAreas: the code(s) from this list that best fit the problem, at most ${SUGGESTED_AREAS_MAX}, or [] if the conversation doesn't make it clear. Use only these codes:
${suggest.map((a) => `  ${a.code}: ${a.name}`).join("\n")}
suggestedTitle and suggestedAreas need no sources.`
    : "";
  const also = suggest && input.titleAlsoIn ? LANGUAGE_NAME[input.titleAlsoIn] : null;
  const suggestJson = suggest ? `, "suggestedTitle": ""${also ? `, "suggestedTitleAlso": ""` : ""}, "suggestedAreas": ["CODE"]` : "";
  // Handles follow the input order, so each one's note is the input's at the same place.
  const docList =
    docsForPrompt(input.documents)
      .map((d, i) => `${d.id}: ${nameForPrompt(input.documents[i]!)}${documentRemarks(input.documents[i])}`)
      .join("\n") || "(none available to cite)";
  const recordingRules = input.documents.some(isRecording) ? `
- A document marked as an automatic transcript is a recording that a machine wrote down. Call it "the recording", never "the document" or "the uploaded document". Its names and numbers may be misheard. When a name in it sounds like one the client typed, the case details give or another document shows, it is the same one: use that spelling in every field and do not list the misheard one. List the recording's own spelling of each misheard name in misheardNames: only names, never a number, a date or a word like "landlord". When a number in it differs from what the client typed or another document shows, use the other source's. A misheard name or number is never a conflict. When a name's spelling or an amount comes only from a recording, use it as heard, include the person in people, and also add a question to missing with "recording": true asking to check it in the recording. A different date or a different account of what happened can still be a conflict.` : "";

  return `${INTAKE_FILE_TAG} You are organising a client's intake conversation for ${input.tenantCode === "KR" ? "a Korean lawyer" : input.tenantCode === "PH" ? "a Philippine lawyer" : "a UK solicitor"} who has not read it yet. Write every client-visible field (summary,${suggest ? " suggestedTitle," : ""} storySoFar, timeline, facts, goals, concerns, questions, people roles and missing) in ${language}, whatever language the client or the documents use, and never mix languages between fields. Preserve names, source quotations, and JSON keys and enum values as written. You are not giving legal advice and must not propose a legal strategy, predict an outcome, or recommend a course of action.

Today's date is ${input.today}.

${caseDetailsBlock({ ...input.caseDetails, notes: formNote && `given below as ${FORM_NOTE_HANDLE}` }, input.parties, (input.tenantCode ?? "UK") === "UK")}
${formNoteBlock}
Attached files: ${input.attachedDocumentCount ?? input.documents.length}. Documents on this case (use the passage identifiers below for citations):
${docList}

Conversation (M1, M2, …). Only the client's messages${formNote ? " and case form" : ""} are evidence. The AI's questions, suggestions and drafts supply context and cannot substantiate a case detail:
${chatLines || "(no conversation yet)"}

From the conversation${formNote ? `, the client's case form (${FORM_NOTE_HANDLE})` : ""} and the documents only — never invent or infer anything not stated — extract:
- For every person add "kind": "client", "opponent", "witness", "other" or "unknown". "client" means the person whose job, property, money, injury or dispute is at issue. When a speaker helps someone else, mark the helper "other" and the affected person "client" if the source identifies them. Merely introducing oneself does not establish who owns the claim. An organisation can be the other side. People named only as its employees, representatives or contacts are other, even when they communicated for it. Only mark an individual opponent if the client or a document identifies a distinct personal dispute with them. Preserve separately alleged individual conduct and actual co-parties. Keep all names for redaction even when their role is unknown.
- A building or street named only as an address is a location, not a participant.
- Distinguish what has happened from what the client anticipates, who made each allegation, and what they want to prepare for. A threatened claim, hearing or complaint is not filed or scheduled unless the source says so.
- ${incidentTownInstruction((input.tenantCode ?? "UK") === "UK", true)}
- Apply the client's latest explicit correction to their own account across all fields, including storySoFar. A chat correction replaces the earlier detail${formNote ? `, including one in ${FORM_NOTE_HANDLE}` : ""}. Describe the underlying event once with the corrected facts. Editing the case file is not an event in the dispute or an unresolved conflict. Preserve disagreements with independent sources. An assistant question repeating an earlier assumption is not evidence. Distinguish a total from a deduction, and missing supporting evidence from the explanation someone gave.
- people: include every named person, company or organisation from the conversation${formNote ? ", case form" : ""} and documents, even when their role is unclear. All names are needed for redaction. List each person or organisation once: if the same entity is written differently (for example with or without "Co., Ltd."), give one entry with its full name and cite all its sources. Always include the client, with kind "client", when the conversation, the case form or a document gives their name; the client is the person telling the story or the person it is told for, never their child or relative. A child, relative or family member, a doctor, a GP practice, a clinic or a hospital is not on a side of the dispute unless the client or a document says so: give them kind "other", or "witness" when they saw what happened, never "opponent". When a source names the person someone else only calls "the landlord", "the CEO", "the letting agent" or "my son", give one entry under that name, never a second entry for the word. Use the role as the name only when nothing names them. Write roles without a gendered word the source doesn't use for that person: "the client's son", not "his son". Give each their name as written without an attached grammatical particle, their role in ${language}, and source handles. For someone who observed events without bringing or defending the claim, set kind to "witness" and describe only what the source says they observed.
- timeline: dated events, each with a date (YYYY-MM-DD if a full date is given, or null if not), datePrecision ("DAY"/"MONTH"/"YEAR"/"UNKNOWN"), and its source handle(s). Never work out a date yourself — only use one that is actually stated or computable from a stated relative date ("last Tuesday") against today's date.
- facts: other important factual statements, each with its source handle(s).
- goals: what the client said they want to happen. Keep the other side's offer or demand in attributed facts, even when it concerns money the client wants to recover.
- concerns: what the client said they are worried about.
- questionsForLawyer: anything the client explicitly asked to have a lawyer answer, or clearly wants a lawyer's view on, including anything that would be legal advice.
- deadlines: a hearing, deadline or time limit, ONLY when a specific date or clearly stated time is actually given — never computed from a legal rule. Include the date if given (YYYY-MM-DD), else null, and say what was said.
- relationship: the nature of the relationship between the client and the other side that this claim arises from (e.g. "employee of Acme Logistics since 2021", "tenant of 12 Mill Street", "customer under a 2024 service contract") — only when actually stated, never guessed from the type of case alone.
- accountDetails: take each distinct statement about the original arrangement, money or subsequent events in the dispute. Exclude requests about using the app, pausing or adding files, and prefaces about checking a source before correcting a fact. In a mixed message, extract the actual case development on its own. Classify money by what happened to it. Use "originalTerms" for the agreement, "actualPayment" for money actually paid or received (including a later partial refund), "amountInDispute" for what was withheld, charged or remains owed, and "offer" for money proposed. Use "laterDevelopment" for other developments, including a statement that a payment has not arrived. Record each stated amount with its meaning, even when several appear in one sentence. The other side's reasons belong in reasonGiven and the client's desired outcome belongs in goals. For a corrected amount select the shortest complete clause that states its current meaning. For each client-sourced item copy their original clause exactly, including any qualification of the offer or its outcome. Also give each item a "display": the same fact as ${CASE_FACT_WORDING.replace("the client's language", language)}. For a correction, display states only the corrected fact. Do not infer amounts by subtraction. Document-only developments belong in the attributed facts and timeline.
- In accountDetails retain only clauses that still apply after a later correction. A clause naming someone now excluded from the dispute is superseded as an attribution. Never transfer their statement or demand to a newly identified party without a source.
- reasonGiven: the reason the OTHER side gave for the action being disputed (why they say they dismissed, evicted, refused, terminated, etc.) — the reason as stated, never a reason you infer must be true. Give it once, however many messages repeat it.
- For facts, relationship, goals and reasonGiven items also give "display" in the same form as accountDetails.
- missing: open questions a solicitor would need answered that nothing above covers yet (no sources needed). Never ask what this reply already answers in its timeline, facts, deadlines or another list, such as when something happened or in which year. When the client was asked something and said they don't know or aren't sure, never guess the answer: list it here as a question for the lawyer to ask them.
- conflicts: unresolved disagreements about the case, with one source handle from each side. Omit superseded estimates when the client has already clarified which figure is correct.${recordingRules}
- storySoFar: up to ${STORY_SO_FAR_MAX} short lines that tell the client back the most important things they told us, so they can check we understood. Write each line to the client ("You…", "Your manager…"), in ${language}, in plain everyday words with no legal terms. Put the one key detail of each line — a date, an amount, or the key fact — between ** and ** (e.g. "Your manager let you go on **3 March 2026**, effective immediately."), and use no other formatting. Each line has a kind: "DEADLINE" for a date by which something must be done that the client or a document actually stated, including a day the client must do something themselves (e.g. "You must move into your new flat by **20 December 2026**." or a start date they must meet), "FACT" for anything else. Never add advice, a legal view, or anything the client didn't say.${suggestInstructions}

Put citations in the structured sources arrays. Cite client messages as "M1".${formNote ? ` Cite the client's case form as "${FORM_NOTE_HANDLE}".` : ""} Cite each document passage as {"passage":"P1","quote":"exact wording from that passage, with qualifications"}. Use only passage handles printed below. The API resolves the document, revision and page. Do not repeat the known case details above as if you'd found them in the conversation.${formNote ? ` ${FORM_NOTE_HANDLE} is not one of them: extract what it says.` : ""}

${input.documentExcerpts}

The API composes the overview from verified statements. Return null for summary.

Reply with only this JSON and nothing else, omitting a list entirely (as []) when there's nothing to put in it:
{"summary": null, "people": [{"name": "", "role": "", "kind": "unknown", "sources": ["M1"]}], "incidentTown": [{"text": "", "sentence": 1, "sources": ["M1"]${(input.tenantCode ?? "UK") === "UK" ? ', "ukJurisdiction": null' : ""}}], "timeline": [{"text": "", "date": null, "datePrecision": "UNKNOWN", "sources": ["M2"]}], "facts": [{"text": "", "display": "", "sources": ["M1"]}], "goals": [{"text": "", "display": "", "sources": ["M1"]}], "concerns": [{"text": "", "sources": ["M1"]}], "questionsForLawyer": [{"text": "", "sources": ["M1"]}], "deadlines": [{"text": "", "date": null, "sources": ["M1"]}], "relationship": [{"text": "", "display": "", "sources": ["M1"]}], "accountDetails": [{"kind":"originalTerms|actualPayment|amountInDispute|offer|laterDevelopment","text":"exact source clause","display":"","sources":["M1"]}], "reasonGiven": [{"text": "", "display": "", "sources": ["M1"]}], "missing": [{"question": "", "why": ""}], "conflicts": [{"description": "", "sources": ["M1", {"passage":"P1","quote":"exact document wording"}]}], "storySoFar": [{"kind": "FACT", "text": "", "sources": ["M1"]}]${recordingRules ? ', "misheardNames": [""]' : ""}${suggestJson}}`;
}

interface RawSourced {
  sources?: unknown;
}

function isNoteHandle(raw: unknown): boolean {
  if (raw && typeof raw === "object" && "passage" in raw) return isNoteHandle(raw.passage);
  return typeof raw === "string" && raw.trim().replace(/^\[|\]$/gu, "").toUpperCase() === FORM_NOTE_HANDLE;
}

function parseSourceHandle(raw: unknown, docs: IntakeDocumentInput[], messages: IntakeMessageInput[], notes: string | null): IntakeSource | null {
  let passageHandle: string | undefined, quote: unknown, suppliedPage: unknown;
  // The form is cited like a message, but a reader can use a passage's shape for it.
  if (isNoteHandle(raw)) return formNoteSource(notes);
  if (raw && typeof raw === "object" && "passage" in raw && typeof raw.passage === "string") {
    passageHandle = raw.passage.trim().toUpperCase();
    quote = "quote" in raw ? raw.quote : null;
    suppliedPage = "page" in raw ? raw.page : undefined;
    raw = passageHandle;
  }
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  const pageMatch = /^(.+?)\s+p\.?\s*(\d+)$/i.exec(value);
  const ref = pageMatch ? pageMatch[1]! : value;
  const page = pageMatch ? Number(pageMatch[2]) : null;

  const docId = !passageHandle && resolveDocumentRef(ref, docs);
  if (docId || passageHandle) {
    const doc = docs.find(d => passageHandle ? d.passages?.some(p => p.handle === passageHandle) : d.id === docId);
    if (!doc?.extractionRevision) return null;
    const matches = doc.passages?.filter(p => p.caseDocumentId === doc.id && (passageHandle
      ? p.handle === passageHandle && (suppliedPage === undefined || suppliedPage === p.pageNumber) && containsSourceQuote(p.text, quote)
      : page === null || p.pageNumber === page)) ?? [];
    if (matches.length !== 1 || !matches[0]?.text.trim() || !matches[0].chunkIds.length) return null;
    const passage = matches[0];
    return { kind: "DOCUMENT", messageId: null, documentId: doc.id, documentName: doc.name, page: passage.pageNumber,
      quote: typeof quote === "string" ? quote : passage.text, chunkIds: passage.chunkIds, extractionRevision: doc.extractionRevision };
  }
  const msgId = resolveMessageRef(ref, messages);
  if (msgId && messages.some((m) => m.id === msgId && m.role === "user")) return { kind: "CLIENT", messageId: msgId, documentId: null, documentName: null, page: null };
  return null;
}

function parseSources(raw: RawSourced, docs: IntakeDocumentInput[], messages: IntakeMessageInput[], notes: string | null = null): IntakeSource[] {
  const list = Array.isArray(raw.sources) ? raw.sources : [];
  const found = list.map((s) => parseSourceHandle(s, docs, messages, notes));
  // The text of a claim relying on several records cannot survive the loss of one of them.
  if (found.some((s, i) => !s && !/^\[?m\d+\]?$/i.test(String(list[i]).trim()))) return [];
  const resolved = found.filter((s): s is IntakeSource => s !== null);
  const claim = "text" in raw ? str(raw.text).replace(/\*\*/gu, "") : "";
  for (const source of resolved) if (claim) {
    const sentence = sourceSentences(accountText(source, messages, notes)).find(s => s === claim);
    if (sentence) source.quote = sentence;
  }
  const seen = new Set<string>();
  return resolved.filter((s) => {
    const key = JSON.stringify([s.kind, s.messageId, s.documentId, s.chunkIds, s.quote]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** What the client wrote in the message or form note a source cites; empty for a document. */
function accountText(source: IntakeSource, messages: IntakeMessageInput[], notes: string | null): string {
  if (isFormNote(source)) return formNoteText(notes);
  return source.kind === "CLIENT" ? messages.find(m => m.id === source.messageId && m.role === "user")?.text ?? "" : "";
}

/** A stable id for one extracted item: the same text and kind always gets the same id, so a
 * re-run that finds the same things doesn't reshuffle what the client has already seen linked
 * from the chat or a document. */
function stableId(kind: string, text: string): string {
  return crypto.createHash("sha1").update(`${kind}:${text.trim().toLowerCase()}`).digest("hex").slice(0, 16);
}

const MAX_LIST = 40;

/** Localities can include a district and city as one source-grounded place. */
export function isLocalityName(value: unknown): value is string {
  if (typeof value !== "string" || !value.trim() || value.length > 100) return false;
  const components = value.trim().split(/,\s*/u);
  return components.length <= 3 && components.every(part => /^[\p{L}\p{M}][\p{L}\p{M}\p{N} .’'-]*$/u.test(part));
}

export function parseIncidentTown(value: unknown, messages: IntakeMessageInput[]): NonNullable<IntakeFormFields["incidentTown"]> | null {
  // Some readers unwrap a single sourced location. Both shapes must pass the same checks.
  const entries = Array.isArray(value) ? value : [value];
  if (entries.length !== 1) return null;
  const [raw] = arr(entries);
  const town = str(raw?.text);
  if (!raw || !isLocalityName(town)) return null;
  const literal = town.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Korean place names in ordinary sentences take attached case particles.
  const korean = /[가-힣]$/u.test(town);
  const district = "(?:특별자치시|광역시|특별시|시|도|군|구)?";
  const suffix = korean ? `${district}(?:에서는|에서|에는|으로|까지|이라고|라고|입니다|이에요|예요|이고|이고요|이며|이었고|였습니다|였고|였어요|에|의|은|는|이|가|로)?` : "";
  const named = new RegExp(`(?<![\\p{L}\\p{M}])${literal}${suffix}(?![\\p{L}\\p{M}])`, "iu");
  const homeMention = korean ? new RegExp(`(?<![\\p{L}\\p{M}])${literal}${district}에(?:서|는)?\\s*(?:살(?:아요|고|지만|았어요)|삽니다|거주(?:해요|합니다|하고|하지만))|(?:거주지|집\\s*주소|사는\\s*곳)(?:은|는|가|이)?\\s*${literal}${district}`, "gu") : null;
  const evidence = str(raw.evidence);
  // The form has its own field for the town: only a message can place the incident.
  const cited = { ...raw, sources: Array.isArray(raw.sources) ? raw.sources.filter(s => !isNoteHandle(s)) : [] };
  const sources = parseSources(cited, [], messages).filter((s) => messages.some((m) => {
    if (m.id !== s.messageId || m.role !== "user") return false;
    let source = m.text;
    if (raw.sentence !== undefined) {
      if (typeof raw.sentence !== "number" || !Number.isInteger(raw.sentence)) return false;
      source = sourceSentences(source)[raw.sentence - 1] ?? "";
    } else if (evidence && (!source.includes(evidence) || !named.test(evidence))) return false;
    const clauses = source.split(/[.!?。！？;\n]|\b(?:but|pero|ngunit)\b/iu);
    return clauses.some((clause) => named.test(homeMention ? clause.replace(homeMention, " ") : clause) &&
      !new RegExp(`^\\s*(?:I live in|my home (?:is|address is) in|nakatira (?:ako (?:ngayon )?|na ako )sa)\\s+${literal}\\s*$`, "iu").test(clause));
  }));
  if (!sources.length) return null;
  const last = messages.filter((m) => m.role === "user").at(-1);
  const quote = str(raw.correctionQuote);
  const correctionMessageId = last && quote && named.test(quote) && last.text.includes(quote) && sources.some((s) => s.messageId === last.id) ? last.id : undefined;
  const item = { id: stableId("town", town), text: town, sources, ...(correctionMessageId && { correctionMessageId }) };
  if ("ukJurisdiction" in raw) {
    // "Glasgow" or "Scotland" with no region set: the place itself says which part of the UK it is.
    return { ...item, ukJurisdiction: UK_JURISDICTIONS.find((region) => region === raw.ukJurisdiction) ?? ukPlaceChipOf(town) };
  }
  const said = messages.filter((m) => m.role === "user" && sources.some((s) => s.messageId === m.id)).map((m) => m.text);
  const region = statedRegion(str(raw.region), town, said);
  return region ? { ...item, region } : item;
}

/** Whether a client-visible line is in the file's one language. Names and quotations may stay in
 * another script, so English and Filipino only fail on a line that is mainly Korean; Korean must
 * have Korean in it. */
export function fitsOutputLanguage(text: string, language: PlanLanguage): boolean {
  if (language === "ko") return fitsLanguage(text, "ko");
  // A quotation stays in the language it was said in.
  return languageOf(text.replace(/“[^”]*”|"[^"]*"|「[^」]*」|‘[^’]*’/gu, " ")) !== "ko";
}

/** The parsed file with every client-visible line that isn't in `language` taken out: a wrong-
 * language title is never applied, and a wrong-language story line, event, fact, goal or concern is
 * dropped (the summary falls back to the app's provisional one). `dropped` counts what was removed. */
export function withoutMisfitLanguage(parsed: ParsedIntake, language: PlanLanguage): { parsed: ParsedIntake; dropped: number } {
  let dropped = 0;
  const fits = (text: string | null | undefined) => {
    const ok = !text || fitsOutputLanguage(text, language);
    if (!ok) dropped++;
    return ok;
  };
  const kept = {
    ...parsed,
    summary: fits(parsed.summary) ? parsed.summary : null,
    suggestedTitle: fits(parsed.suggestedTitle) ? parsed.suggestedTitle : null,
    storySoFar: parsed.storySoFar.filter((l) => fits(l.text)),
    timeline: parsed.timeline.filter((e) => fits(e.text)),
    facts: parsed.facts.filter((f) => fits(f.text)).map((f) => (!f.display || fitsOutputLanguage(f.display, language) ? f : { ...f, display: undefined })),
    goals: parsed.goals.filter((g) => fits(g.text)),
    concerns: parsed.concerns.filter((c) => fits(c.text)),
  };
  return { parsed: kept, dropped };
}

/** The same text (or name) twice gets the same stable id, which breaks list keys downstream. Keeps
 * the first and folds the later ones' sources into it, so nothing the AI cited is lost. */
function dedupe<T extends { id: string; sources?: IntakeSource[] }>(items: T[]): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    const first = seen.get(item.id);
    if (!first) {
      seen.set(item.id, item);
      continue;
    }
    if (first.sources && item.sources) {
      const known = new Set(first.sources.map((s) => JSON.stringify(s)));
      for (const s of item.sources) if (!known.has(JSON.stringify(s))) first.sources.push(s);
    }
  }
  return [...seen.values()];
}

/** #928: five clauses can be reworded into one sentence ("The client rents the flat."), which the
 * client sees five times. Items shown the same are one item, keeping the first and every source. */
export function onceAsShown<T extends IntakeItem & { display?: string }>(items: T[]): T[] {
  const key = (item: T) => (item.display ?? item.text).normalize("NFKC").toLowerCase().replace(/[\s.。!！]+$/u, "").replace(/\s+/gu, " ").trim();
  const seen = new Map<string, T>();
  const kept: T[] = [];
  for (const item of items) {
    const first = seen.get(key(item));
    if (!first) {
      seen.set(key(item), item);
      kept.push(item);
      continue;
    }
    const known = new Set(first.sources.map((s) => JSON.stringify(s)));
    for (const s of item.sources) if (!known.has(JSON.stringify(s))) first.sources.push(s);
  }
  return kept;
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

export interface ParsedIntake {
  incidentTown?: IntakeFormFields["incidentTown"];
  summary: string | null;
  people: CaseIntake["people"];
  timeline: CaseIntake["timeline"];
  facts: CaseIntake["facts"];
  goals: CaseIntake["goals"];
  concerns: CaseIntake["concerns"];
  questionsForLawyer: CaseIntake["questionsForLawyer"];
  deadlines: CaseIntake["deadlines"];
  relationship: IntakeItem[];
  roleAndTerms: IntakeItem[];
  reasonGiven: IntakeItem[];
  currentStatus: IntakeItem[];
  missing: CaseIntake["missing"];
  /** A recording's own spellings of names used in their right spelling here, kept to be redacted. */
  misheardNames: string[];
  conflicts: CaseIntake["conflicts"];
  storySoFar: IntakeStoryLine[];
  /** Only when the prompt asked for it (buildIntakePrompt's suggestFrom); null otherwise. */
  suggestedTitle: string | null;
  /** The same title in the other language the site's app has (KR). */
  suggestedTitleAlso?: string | null;
  /** Codes from `areaCodes` only; [] when none was given or the prompt didn't ask. */
  suggestedAreas: string[];
}

/** A story line as the screen shows it: one line, no list marker, and `**` only in pairs (an
 * unpaired one would leave the app showing stray asterisks, so all of them go). Null when there's
 * nothing left or it's too long to be a line. */
function storyLineText(raw: unknown): string | null {
  let text = str(raw).replace(/\s+/g, " ").replace(/^(?:[-*•]|\d+[.)])\s+/, "").trim();
  if ((text.match(/\*\*/g) ?? []).length % 2 !== 0) text = text.replace(/\*\*/g, "");
  if (!text.replace(/\*\*/g, "").trim() || text.length > STORY_LINE_MAX_CHARS) return null;
  return text;
}

/** A suggested title: one line, no quotes around it, no full stop, cut at a word. */
function suggestedTitleText(raw: unknown): string | null {
  const text = str(raw)
    .replace(/\s+/g, " ")
    .replace(/^["'“‘]+|["'”’]+$/g, "")
    .replace(/[.。]$/, "")
    .trim();
  return text ? cutAtWord(text, SUGGESTED_TITLE_MAX) : null;
}

/** Plain-text summaries may come from older readers that printed their internal citation lists. */
export function plainIntakeSummary(raw: unknown): string | null {
  return str(raw)
    .replace(/\*\*([^*]+?)\*\*/gu, "$1")
    .replace(/[ \t]*\((?:[MD]\d+(?:\s+p\.\s*\d+)?(?:\s*[,;]\s*[MD]\d+(?:\s+p\.\s*\d+)?)+|D\d+\s+p\.\s*\d+)\)/gu, "")
    .trim() || null;
}

/** Parses the AI's JSON reply. Returns null when there's nothing usable at all (no summary and no
 * extracted lists) — the caller then keeps whatever was there before. Every source is resolved
 * against the real documents/messages this run was built from; a handle that matches none is
 * dropped. An item left with no sources is dropped too, except `missing` (never sourced) and the
 * top-level `summary`. A conflict needs at least two surviving sources, or it's dropped: a single
 * source can't itself be a disagreement. A story line needs a source like any other item.
 * `areaCodes` are the site's case-area codes a suggestedAreas entry must be one of. `notes` is the
 * case form's note, cited as F1; without one an item citing it is dropped. */
export function parseIntakeReply(reply: string, docs: IntakeDocumentInput[], messages: IntakeMessageInput[], areaCodes: string[] = [], notes: string | null = null): ParsedIntake | null {
  const start = reply.indexOf("{");
  const end = reply.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(reply.slice(start, end + 1));
  } catch {
    return null;
  }

  const summary = plainIntakeSummary(parsed.summary);

  const peopleAll = arr(parsed.people)
    .map((raw): CaseIntake["people"][number] | null => {
      const name = str(raw.name);
      if (!name) return null;
      const sources = parseSources(raw, docs, messages, notes);
      if (!sources.length) return null;
      const role = str(raw.role) || "involved";
      const opposing = raw.kind === "opponent" || (raw.kind == null && participantKind({ role }) === "opponent");
      const nameInSource = sources.some((source) => source.kind === "DOCUMENT" ||
        accountText(source, messages, notes).toLowerCase().includes(name.toLowerCase()));
      if (!nameInSource) return null;
      const self = opposing && (messages.some((m) => m.role === "user" && introducesSelf(m.text, name)) || introducesSelf(formNoteText(notes), name));
      const kind = self ? "unknown" : raw.kind;
      const supportedRole = self && participantKind({ role }) === "opponent" ? "unknown" : role;
      const person = { id: stableId("person", name), name, role: supportedRole, text: supportedRole, sources };
      return kind === "client" || kind === "opponent" || kind === "other" || kind === "unknown" || kind === "witness" ? { ...person, kind } : person;
    })
    .filter((x): x is CaseIntake["people"][number] => x !== null);
  const people = mergeSameEntities(dedupe(peopleAll)).slice(0, MAX_LIST);

  const timelineAll = arr(parsed.timeline)
    .map((raw): CaseIntake["timeline"][number] | null => {
      const text = str(raw.text);
      if (!text) return null;
      const sources = parseSources(raw, docs, messages, notes);
      if (!sources.length) return null;
      const date = plausibleIsoDate(raw.date);
      const precision = (["DAY", "MONTH", "YEAR", "UNKNOWN"] as const).includes(raw.datePrecision as never) ? (raw.datePrecision as CaseIntake["timeline"][number]["datePrecision"]) : "UNKNOWN";
      return { id: stableId("event", text), text, date, datePrecision: date ? precision : "UNKNOWN", sources };
    })
    .filter((x): x is CaseIntake["timeline"][number] => x !== null);
  const timeline = dedupe(timelineAll)
    .sort((a, b) => (a.date && b.date ? a.date.localeCompare(b.date) : a.date ? -1 : b.date ? 1 : 0))
    .slice(0, MAX_LIST);

  const simpleList = (key: string, kind: string, entries = arr(parsed[key]), accepts?: (source: IntakeSource, text: string) => boolean) =>
    dedupe(entries
      .map((raw): CaseIntake["facts"][number] | null => {
        const text = str(raw.text);
        if (!text) return null;
        const cited = parseSources(raw, docs, messages, notes);
        const sources = accepts ? cited.filter((source) => accepts(source, text)) : cited;
        if (!sources.length) return null;
        // A clause can be a fragment of its sentence; the sentence still sources its amounts.
        const sentences = sources.flatMap((source) => sourceSentences(accountText(source, messages, notes)).filter((x) => x.includes(text)));
        const display = rewordingOf(raw.display, text, sentences.join("\n"));
        return { id: stableId(kind, text), text, ...(display && display !== text && { display }), sources };
      })
      .filter((x): x is CaseIntake["facts"][number] => x !== null))
      .slice(0, MAX_LIST);

  const facts = simpleList("facts", "fact", undefined, (source, text) => source.kind === "DOCUMENT" || !isIntakeAside(text));
  const goals = simpleList("goals", "goal");
  const concerns = simpleList("concerns", "concern");
  const questionsForLawyer = simpleList("questionsForLawyer", "question");
  const relationship = onceAsShown(simpleList("relationship", "relationship"));
  const reasonGiven = onceAsShown(simpleList("reasonGiven", "reasonGiven"));
  const quotedByClient = (source: IntakeSource, text: string) => accountText(source, messages, notes).includes(text);
  const details = Array.isArray(parsed.accountDetails) ? arr(parsed.accountDetails) : null;
  const statedStatus = simpleList("currentStatus", "currentStatus",
    details?.filter((item) => item.kind === "offer" || item.kind === "laterDevelopment"), (source, text) => quotedByClient(source, text) && !isIntakeAside(text));
  const offerTexts = new Set(details?.filter((item) => item.kind === "offer").map((item) => str(item.text)));
  const offers = statedStatus.filter((item) => offerTexts.has(item.text));
  // A quotation cut off at "but" (or the Korean ending -지만) loses the outcome.
  // Complete it only from the same source sentence as the verified quotation.
  const completed = new Set<IntakeItem>();
  for (const offer of offers) {
    const source = offer.sources[0];
    const sentence = source && sourceSentences(accountText(source, messages, notes)).find((s) => s.includes(offer.text));
    if (!sentence) continue;
    const start = sentence.indexOf(offer.text);
    const tail = sentence.slice(start + offer.text.length);
    if (tail && (/(?:지만|\bbut|\bpero)[,\s]*$/iu.test(offer.text) || /^[,\s]*(?:하지만|그렇지만|그러나|but\b|pero\b)/iu.test(tail))) {
      offer.text = sentence.slice(start);
      offer.id = stableId("currentStatus", offer.text);
      completed.add(offer);
    }
  }
  const foldedInto = (item: IntakeItem) => offers.find((offer) => offer !== item && offer.text.length > item.text.length &&
    offer.text.includes(item.text) && offer.sources.some((s) => s.messageId === item.sources[0]?.messageId));
  // A completed quote now includes the outcome, so its wording must too: add the folded item's,
  // or show the quote itself rather than half the fact.
  for (const offer of completed) {
    const outcome = statedStatus.filter((item) => foldedInto(item) === offer).map((item) => item.display);
    if (offer.display && outcome.length && outcome.every(Boolean)) offer.display = [offer.display, ...outcome].join(" ");
    else delete offer.display;
  }
  const currentStatus = onceAsShown(statedStatus.filter((item) => !foldedInto(item)));
  const quotedTerms = simpleList("roleAndTerms", "roleAndTerms",
    details?.filter((item) => item.kind === "originalTerms" || item.kind === "actualPayment" || item.kind === "amountInDispute"),
    details ? (source, text) => source.kind === "DOCUMENT" || (quotedByClient(source, text) &&
      !offers.some((offer) => offer.text.includes(text) && offer.sources.some((s) => s.messageId === source.messageId))) : undefined);
  const roleAndTerms = onceAsShown(currentTerms(quotedTerms, new Map(messages.map((m, index) => [m.id, index]))));
  const incidentTown = parseIncidentTown(parsed.incidentTown, messages);

  const deadlinesAll = arr(parsed.deadlines)
    .map((raw): CaseIntake["deadlines"][number] | null => {
      const text = str(raw.text);
      if (!text) return null;
      const sources = parseSources(raw, docs, messages, notes);
      if (!sources.length) return null;
      return { id: stableId("deadline", text), text, date: plausibleIsoDate(raw.date), sources };
    })
    .filter((x): x is CaseIntake["deadlines"][number] => x !== null);
  const deadlines = dedupe(deadlinesAll).slice(0, MAX_LIST);

  const heardText = docs.filter(isRecording).flatMap(d => d.passages ?? []).map(p => p.text);
  // These are redacted, so only names, and only ones the recording has.
  const misheardNames = (Array.isArray(parsed.misheardNames) ? parsed.misheardNames : []).map(str)
    .filter(name => isPersonName(name) && heardText.some(t => t.toLowerCase().includes(name.toLowerCase())));

  const missingAll = arr(parsed.missing)
    .map((raw): CaseIntake["missing"][number] | null => {
      const question = str(raw.question);
      if (!question) return null;
      const why = str(raw.why);
      const recording = heardText.length > 0 && (raw.recording === true || misheardNames.some(name => `${question} ${why}`.toLowerCase().includes(name.toLowerCase())));
      return { id: stableId("gap", question), question, why, ...(recording && { recording }) };
    })
    .filter((x): x is CaseIntake["missing"][number] => x !== null);
  const missing = dedupe(missingAll).slice(0, MAX_LIST);

  const conflictsAll = arr(parsed.conflicts)
    .map((raw): CaseIntake["conflicts"][number] | null => {
      const description = str(raw.description);
      if (!description) return null;
      const sources = parseSources(raw, docs, messages, notes);
      if (sources.length < 2) return null;
      return { id: stableId("conflict", description), description, sources };
    })
    .filter((x): x is CaseIntake["conflicts"][number] => x !== null);
  const conflicts = dedupe(conflictsAll).slice(0, MAX_LIST);

  const storyAll = arr(parsed.storySoFar)
    .map((raw): IntakeStoryLine | null => {
      const text = storyLineText(raw.text);
      if (!text) return null;
      const sources = parseSources(raw, docs, messages, notes);
      if (!sources.length) return null;
      const kind = raw.kind === "DEADLINE" ? "DEADLINE" : "FACT";
      return { id: stableId(`story-${kind}`, text), kind, text, sources };
    })
    .filter((x): x is IntakeStoryLine => x !== null);
  // Facts first, deadlines last, each in the order the AI gave them; then the screen's limit.
  const storySoFar = [...dedupe(storyAll.filter((l) => l.kind === "FACT")), ...dedupe(storyAll.filter((l) => l.kind === "DEADLINE"))].slice(0, STORY_SO_FAR_MAX);

  const suggestedTitle = suggestedTitleText(parsed.suggestedTitle);
  const known = new Set(areaCodes);
  const suggestedAreas = [...new Set((Array.isArray(parsed.suggestedAreas) ? parsed.suggestedAreas : []).map(str).filter((c) => known.has(c)))].slice(0, SUGGESTED_AREAS_MAX);

  const nothingUsable =
    !summary && !incidentTown &&
    ![people, timeline, facts, goals, concerns, questionsForLawyer, deadlines, relationship, roleAndTerms, reasonGiven, currentStatus, missing, conflicts, storySoFar].some((l) => l.length);
  if (nothingUsable) return null;

  return {
    summary,
    ...((incidentTown || Array.isArray(parsed.incidentTown)) && { incidentTown }),
    people,
    timeline,
    facts,
    goals,
    concerns,
    questionsForLawyer,
    deadlines,
    relationship,
    roleAndTerms,
    reasonGiven,
    currentStatus,
    missing,
    misheardNames,
    conflicts,
    storySoFar,
    suggestedTitle,
    ...("suggestedTitleAlso" in parsed && { suggestedTitleAlso: suggestedTitleText(parsed.suggestedTitleAlso) }),
    suggestedAreas,
  };
}

function arr(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
}

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAST_DAYS = 3650;
const MAX_AHEAD_DAYS = 3650;

/** A real calendar date, not implausibly far from now — same guard as
 * client-request-brief.service.ts's plausibleDeadline, generalised to any extracted date. */
function plausibleIsoDate(value: unknown, now: Date = new Date()): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const at = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== value) return null;
  const days = Math.round((at.getTime() - Date.parse(`${siteDay(now)}T00:00:00Z`)) / DAY_MS);
  return days < -MAX_PAST_DAYS || days > MAX_AHEAD_DAYS ? null : value;
}

export { documentHandles, excerptsWithHandles };
