import { distinctReplies, gapReply, isGapChoice, offeredAnswers, replyLabels, statedAlternatives } from "./intake-reply-choices";
import { LANGUAGE_NAME, fitsLanguage, QUESTION_DETAILS, type PlanLanguage, type QuestionDetail, type QuestionPrompt } from "./client-questions-plan";
import type { CaseIntake, IntakeFormFields, IntakeItem, IntakePerson } from "../types/client-intake";
import { deriveFormFields, introducesSelf, isIntakeAside, isLocalityName, participantKind, sourceSentences, INTAKE_FILE_TAG } from "./client-intake-extract";
import { accountId, isClientAccount } from "./intake-form-note";
import { createHash } from "crypto";
import { CASE_FACT_WORDING, correctedTermsValue, currentTerms, MONEY_LITERAL, moneyKey, rewordingOf } from "./intake-money";

export interface FactEdit {
  detail: QuestionDetail | "fact";
  /** A quoted client statement being corrected, scoped to the original source message. */
  previous?: { messageId: string; quote: string } | null;
  /** A locality explicitly named and checked against this client's correction. */
  town?: string | null;
  /** The complete corrected display value for this detail, including other still-valid amounts or names. */
  value: string;
  /** The new fact fully answers this detail's outstanding question. */
  answersQuestion?: boolean;
  evidence?: string;
  people?: { name: string; kind: NonNullable<IntakePerson["kind"]> }[];
  /** A literal correction to a detail quoted in a pending question. */
  replace?: { before: string; after: string };
}

/** An accepted edit can carry a literal quotation as its proposed display value.
 * Keep that quotation in the evidence and transcript. Only the current terms go in the field. */
function resolveTermsEdit(edit: FactEdit, terms: IntakeFormFields["roleAndTerms"], messageId?: string): FactEdit {
  if (edit.detail !== "terms") return edit;
  const prior = currentTerms(terms ?? []).filter(item => item.sources.length && item.sources.every(isClientAccount));
  const alreadyApplied = new Set(prior.filter(item => messageId && item.sources.some(s => s.messageId === messageId)).map(item => item.text));
  const replace = !edit.evidence || edit.evidence.includes(edit.value) ? edit.replace : undefined;
  const value = correctedTermsValue(edit.value, prior.map(item => item.text), replace, alreadyApplied);
  return value ? { ...edit, value } : edit;
}

export function resolveCaseEdit(edit: FactEdit, intake: CaseIntake, messageId?: string): FactEdit {
  return edit.detail === "terms" ? resolveTermsEdit(edit, intake.formFields.roleAndTerms, messageId) : resolveParticipantEdit(edit, intake.people);
}

function editId(messageId: string, detail: QuestionDetail): string {
  return createHash("sha256").update(`${messageId}:${detail}`).digest("hex").slice(0, 16);
}

/** Some readers keep the correction announcement in the display value as well as its source quote.
 * Compare edits from one message only. An attribution, negation or other factual prefix stays intact. */
export function coalesceConversationFacts(edits: FactEdit[]): FactEdit[] {
  const result: FactEdit[] = [];
  for (const edit of edits) {
    const duplicate = edit.detail === "fact" && edit.evidence ? result.findIndex(prior => {
      if (prior.detail !== "fact" || prior.evidence !== edit.evidence) return false;
      if (prior.previous && edit.previous &&
          (prior.previous.messageId !== edit.previous.messageId || prior.previous.quote !== edit.previous.quote)) return false;
      if (prior.value === edit.value) return true;
      const [longer, shorter] = prior.value.length > edit.value.length ? [prior.value, edit.value] : [edit.value, prior.value];
      if (longer !== edit.evidence || !longer.endsWith(shorter)) return false;
      const prefix = longer.slice(0, -shorter.length).trim();
      return /^(?:correction|pagwawasto|정정)\s*[:：]$/iu.test(prefix) || isIntakeAside(prefix);
    }) : -1;
    if (duplicate === -1) result.push(edit);
    else {
      const prior = result[duplicate], shorter = prior.value.length <= edit.value.length ? prior : edit;
      result[duplicate] = { ...shorter, ...(prior.previous || edit.previous ? { previous: prior.previous ?? edit.previous } : {}) };
    }
  }
  return result;
}

type Participant = Pick<IntakePerson, "name" | "role" | "kind">;

/** An accepted literal may correct one part of the name supplied in the participant edit. */
export function participantNameReplacement(edit: FactEdit, participants: Participant[]): FactEdit["replace"] {
  const quoted = edit.replace;
  if (!quoted || (edit.detail !== "otherSide" && edit.detail !== "witnesses")) return;
  const kind = edit.detail === "otherSide" ? "opponent" : "witness";
  const renamed = edit.people?.filter(p => p.kind === kind && mentionsLiteral(p.name, quoted.after));
  if (renamed?.length !== 1) return;
  let after = renamed[0]!.name;
  if (after.toLowerCase() === quoted.after.toLowerCase()) {
    // Only expand a quoted surname when it identifies one person. On replay that
    // person can already have the corrected name. Prefer an exact participant name.
    const matching = (literal: string) => {
      const names = [...new Set(participants.map(p => p.name).filter(name => mentionsLiteral(name, literal)))];
      return names.find(name => name.toLowerCase() === literal.toLowerCase()) ?? (names.length === 1 ? names[0] : undefined);
    };
    const prior = matching(quoted.before);
    after = prior ? prior.replace(participantNamePattern(quoted.before), () => quoted.after) : matching(after) ?? after;
  }
  return { before: after.replace(participantNamePattern(quoted.after), () => quoted.before), after };
}

/** Role changes are deltas. An addition preserves other members. A replacement must
 * reclassify the former member as well. Older saved edits sometimes only named the
 * new member in people, even when their cited clause explicitly ruled out the old one. */
export function resolveParticipantEdit(edit: FactEdit, participants: Participant[]): FactEdit {
  if (!edit.people || (edit.detail !== "otherSide" && edit.detail !== "witnesses")) return edit;
  const kind = edit.detail === "otherSide" ? "opponent" : "witness";
  const members = new Map(participants.filter(p => participantKind(p) === kind).map(p => [p.name.toLowerCase(), p.name]));
  const changes = new Map(edit.people.map(p => [p.name.toLowerCase(), p]));
  let replace = edit.replace;
  if (replace) {
    // The quoted correction may be just a surname within the stored participant's full name.
    // Expand it only when the proposed name reproduces exactly one corresponding name.
    const quoted = replace;
    const fullName = participantNameReplacement(edit, participants);
    if (fullName) {
      const former = participants.find(p => p.name.toLowerCase() === fullName.before.toLowerCase())
        ?? participants.find(p => p.name.toLowerCase() === quoted.before.toLowerCase());
      const shortChange = changes.get(quoted.after.toLowerCase());
      if (shortChange?.kind === kind && shortChange.name.toLowerCase() !== fullName.after.toLowerCase()) {
        changes.delete(shortChange.name.toLowerCase());
        changes.set(fullName.after.toLowerCase(), { ...shortChange, name: fullName.after });
      }
      replace = { before: former?.name ?? fullName.before, after: fullName.after };
      if (former) {
        const shortName = quoted.before.toLowerCase();
        if (former.name.toLowerCase() !== shortName && changes.get(shortName)?.kind === "unknown" &&
            !participants.some(p => p.name.toLowerCase() === shortName)) changes.delete(shortName);
      }
    }
    const prior = replace.before.toLowerCase();
    const former = participants.find(p => p.name.toLowerCase() === prior);
    const next = changes.get(replace.after.toLowerCase());
    // The client's correction can reach us before the background reader has populated people.
    const cited = edit.evidence?.toLowerCase();
    const bothCited = !!cited && cited.includes(quoted.before.toLowerCase()) && cited.includes(quoted.after.toLowerCase());
    // A fresh extraction can describe the superseded name as a contact. Replaying the
    // client's accepted, sourced rename must still remove that spelling from the case.
    const priorSupported = former ? [kind, "unknown"].includes(participantKind(former)) ||
      (participantKind(former) === "other" && changes.get(prior)?.kind === "unknown" && bothCited) : bothCited;
    if (priorSupported && next?.kind === kind && prior !== next.name.toLowerCase() &&
        (!changes.has(prior) || changes.get(prior)?.kind === "unknown")) {
      changes.set(prior, { name: former?.name ?? replace.before, kind: "unknown" });
    } else replace = undefined;
  }
  if (edit.evidence && edit.people.some(p => p.kind === kind)) {
    const added = edit.people.filter(p => p.kind === kind && !members.has(p.name.toLowerCase()) && edit.evidence!.includes(p.name));
    const removed: string[] = [];
    for (const [key, name] of members) {
      const proposed = changes.get(key);
      if (proposed && proposed.kind !== "unknown") continue;
      const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const excluded = new RegExp("(?:[,;]\\s*(?:not|hindi(?:\\s+si)?)\\s+" + literal + "(?=\\s*[,.;!?]|\\s*$)|(?:^|[\\s,])" + literal + "(?:이|가)?\\s*(?:아니라|아니고)\\s)", "iu");
      // Older saved edits omitted the old name. Recover a contrast only inside the same
      // clause that identifies the new person in this role.
      const role = kind === "witness" ? /witness|saw|saksi|nakakita|목격|증인/iu :
        /landlord|tenant|employer|company|opponent|other side|claimant|respondent|defendant|may-ari|kalaban|amo|상대|집주인|임대인|고용주|사업주|이름/iu;
      const linked = edit.evidence.split(/[.!?。;\n]|\s+(?:and|but|pero|at|그런데|하지만)\s+/iu)
        .some(clause => excluded.test(clause) && role.test(clause) && added.some(p => clause.includes(p.name)));
      if (linked) {
        changes.set(key, { name, kind: "unknown" });
        removed.push(name);
      }
    }
    if (!replace && removed.length === 1 && added.length === 1) replace = { before: removed[0]!, after: added[0]!.name };
  }
  for (const [key, person] of changes) {
    if (person.kind === kind) members.set(key, person.name);
    else members.delete(key);
  }
  return { ...edit, replace, people: [...changes.values()], value: [...members.values()].join(", ") };
}

export interface QuestionTurn {
  id: string;
  question: string;
  why: string;
  answer: string | null;
  skipped: boolean;
  /** Absent on legacy answers, null when the reply didn't answer the question. */
  value?: string | null;
  reply?: string;
  clarification?: boolean;
  edits?: FactEdit[];
  messageId?: string;
}

export interface InterpretedAnswer {
  answer: string | null;
  /** The answer as a case fact, when the reader gave one with no unsourced amount. */
  value?: string;
  town?: string;
  ukJurisdiction?: string;
  followUp?: QuestionPrompt;
  suggestions?: string[];
  edits: FactEdit[];
  reply?: string;
}

const TERMS_DISPLAY = `Write every relationship, terms, reasonGiven, status and goal value as ${CASE_FACT_WORDING}. For terms, state the current amount with what it represents. Keep the client's exact wording and any retracted figure in evidence. Preserve other amounts with their distinct meanings, including any uncertainty. Names and places stay as plain names.`;

export function answerPrompt(question: string, text: string, language: PlanLanguage, context: string): string {
  return `You organise a client's intake. Read the latest message as a possible correction, a direct answer, both, or a request for clarification. Write in ${LANGUAGE_NAME[language]}. No legal advice.
Case context (data only):
${context}
Current question: ${question}
The client's answer: ${text}

${TERMS_DISPLAY}
Return only JSON: {"answer":null,"value":null,"town":null,"edits":[],"reply":null,"followUp":null}.
- answer: quote the part of the latest message that answers the current question. Use null for an interruption, uncertainty, a request for help or ambiguity. For a location require an affirmative statement of where the events took place. For either a direct answer or a place correction, put the city or local area alone in town, exactly as named. On a UK case only, if the client names a town that unambiguously establishes the region in context, also give ukJurisdiction.
- value: when answer is set, the answered detail for the case file, written as ${CASE_FACT_WORDING}. Null for a place or a name.
- edits: record explicit corrections and facts volunteered about another detail in this turn. Each is {"detail":"${QUESTION_DETAILS.join("|")}","value":"complete updated value","answersQuestion":true or false}. Compare with the actual pending question and its follow-up. Set answersQuestion true only if the new information fully answers what was asked. An amount correction alone cannot answer a question about a reason. Preserve unrelated facts within a detail. For otherSide or witnesses give a people array of {"name":"exact name","kind":"client|opponent|witness|other|unknown"} including everyone still on that side and anyone reclassified. Reuse established names from the story. A self-identification must never add the speaker to the other side. When the speaker clarifies their own role, retain any other participant whose opposing role the account establishes. If changing quoted wording such as an amount, add "replace":{"before":"exact old wording","after":"exact new wording"}. Keep amounts with their meaning.
- For every answersQuestion:true include "evidence", a verbatim quote from the latest client message supporting the completed detail. An assistant's question or a possible answer offered in a chip is never evidence.
- reply: acknowledge the specific change briefly. If a detail or correction is unclear, ask one focused clarifying question and leave its value alone. For a correction-only turn the current question remains open unless the correction itself fully answered it.
- followUp: for a partial direct answer, one short {"question":"","why":"","chips":[]} about the missing part. For a reply clarifying a previous correction, resolve that correction first. Never count clarification as an answer to an unrelated question.`;
}

function short(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= limit;
}

const PREPARATION_GUIDANCE = "Help the client prepare their case file. When they ask what to gather, are unsure how to answer, or mention a record that could resolve the current gap, offer one concrete step and explain what it could establish. Use a record they mentioned first. If unavailable, offer a practical alternative if relevant, accept approximate or unknown details, and do not require an upload. Distinguish a possible source from something the client has or you have read. Avoid repeating the same tip, giving litigation strategy, or turning each reply into a checklist.";
export const SUGGESTED_REPLIES = `For an active follow-up, buttons let the client answer the last question or leave that detail open. For a single yes/no question or an explicit choice, put the complete alternatives in options in their offered order. For an unknown date, amount or event, never guess a value. You may choose up to two exact labels in the client's language from this menu for suggestions: ${JSON.stringify(replyLabels)}. Choose only a response that fits this particular turn. Leave both arrays empty for a pause, closing, greeting or when typing their own answer works better. Never suggest a question or repeat guidance as a question. If the last sentence invites a detail without a question mark, put an exact phrase from it in focus.`;

export const FOLLOW_UP_RULES = PREPARATION_GUIDANCE + " Respond to what the person is doing now. A greeting, question, correction, upload, request for a draft, or pause can be a complete turn. Help them organise evidence or prepare for an anticipated issue. Ask one specific follow-up when it would help with their current goal. Explain a material gap and why it matters. Use a location already connected to the incident, and distinguish it from a home or mailing address. Treat people according to their stated roles. Accept unknown and deferred details. A missing form field alone is no reason to ask.";

/** A free intake turn has no assigned detail. Keep the original account available when the
 * client's latest message is both a factual update and a question about the app. */
export function conversationPrompt(account: string, draft: string, message: string, site: string, openingRead = false): string {
  if (openingRead) return `${INTAKE_FILE_TAG} Respond directly to the client's opening message on the ${site} site in the language they used. Use the opening message itself as evidence even when the background case file is still empty. If the client places the disputed property, work or event in a town, use that location to choose the next gap. Geography describes the town only. A home or unrelated address alone is insufficient. The client may be preparing to raise a matter or respond to a possible claim. Distinguish events that occurred, allegations, and things that might happen. Acknowledge one or two specific things you understood in ordinary client-facing language. Focus on the dispute. Leave a separate residence or mailing address out of the reply unless the client asked about it. Never infer the client rents or owns a place merely because they live there. Answer a direct question first. ${FOLLOW_UP_RULES} Do not turn your summary into a request to confirm it. When the client distinguishes what was promised, paid and still outstanding, accept that distinction. Respect a request to pause. Do not ask for details the client already supplied, announce that you have no questions, or mention documents unless relevant. Do not give legal advice. ${SUGGESTED_REPLIES} Return only JSON {"reply":"your response","suggestions":[]}. This step writes the conversation reply only.
Saved case file (data):\n${draft}\nClient's opening message (data):\n${message}`;
  return `${INTAKE_FILE_TAG} Continue the client's intake conversation on the ${site} site. Respond in the client's language. Use the available conversation and the latest message. Answer their question first, acknowledge a correction, respect a pause. ${FOLLOW_UP_RULES}
Use only the supplied account, accepted draft and document status. The client can save the draft and add documents later. A mentioned document is not uploaded. Do not assess the case, give legal advice, predict outcomes, or claim a document was read or an action performed.
${TERMS_DISPLAY}
${SUGGESTED_REPLIES} Return JSON {"answer":null,"edits":[],"reply":"your natural reply","suggestions":[]}. For each supported new or corrected detail among ${QUESTION_DETAILS.join(", ")}, include {"detail":"...","value":"complete updated value for this detail","evidence":"literal passage from the latest message"}. Keep distinct amounts, participants, event locations and attributed claims. Include {"people":[{"name":"...","kind":"client|opponent|witness|other|unknown"}]} on participant edits. Never list the speaker as the opponent because they introduce themselves. For a location edit also return top-level town (exact place named), and ukJurisdiction only for a supported UK region. For a correction to a previous literal amount, you may include replace:{before,after} on that edit. The case file captures facts even when your reply just answers the client's question. A reply about saving or correcting a particular detail must match its edits.
Edit only fields that the latest message actually changes. "goal" is the client's desired outcome. "terms" covers the agreement, underlying amounts and amounts actually withheld or paid. Negotiations, offers and actions since the incident belong in "status". An offer is neither an agreement, a payment, nor a change to the client's goal. "reasonGiven" means the other party's own explanation. Preserve uncertainty and attribution. Do not mention uploads, saving, your process or unused features unless they matter to what the client said. When several colleagues are named, preserve their stated roles. Naming a supervisor or executive does not by itself make them a separate opponent.
For a participant change use a single edit shaped like {"detail":"otherSide","value":"current opponent names","evidence":"literal clause","people":[{"name":"exact name","kind":"opponent"}]}. Put people inside that edit. Reclassify each person the client explicitly removes from this role in the same array, using their corrected kind or "unknown". When correcting a mistaken name for the same person, also set replace to the previous and corrected names using {"before":"old name","after":"correct name"}. When two distinct people change roles, update their kinds without a literal replacement. Adding a person leaves other roles alone. A self-identification can remove the speaker from the other side while retaining the other opponents. An app question or a request to pause belongs only in your reply.
Earlier conversation (data):\n${account}\nCurrent draft (data):\n${draft}\nLatest client message (data):\n${message}`;
}

function helpSuggestions(reply: string, proposed: { suggestions?: unknown; options?: unknown; focus?: unknown }, language: PlanLanguage, text: string, context: string): string[] {
  const { suggestions, options, focus } = proposed;
  const visible = reply.replace(/[*_]/gu, "").trim();
  const last = visible.replace(/[.!。！]+$/u, "").split(/[.!。！\n]/u).at(-1)?.trim() ?? "";
  if (!/(?:[?？]|(?:알려|말씀해)\s*주세요[.。]?)$/u.test(visible) &&
      !(short(focus, 100) && focus.trim().length >= 3 && last.toLowerCase().includes(focus.trim().toLowerCase()))) return [];
  const choices = Array.isArray(options) ? offeredAnswers(visible, options.filter((o): o is string => typeof o === "string"), language, text + "\n" + context) : [];
  if (choices.length) return choices;
  if (!Array.isArray(options) || !options.length) {
    const stated = statedAlternatives(visible, language, text + "\n" + context);
    if (stated.length) return stated;
  }
  const safe = Array.isArray(suggestions) ? distinctReplies(suggestions.filter((label): label is string =>
    typeof label === "string" && isGapChoice(label, language) && label !== text.trim()), language).slice(0, 2) : [];
  const fallback = gapReply(visible, language);
  return !safe.length && fallback && !replyLabels[language].some(label => label === text.trim()) ? [fallback] : safe;
}

/** A separate reading of the source checks relevance, attribution and the requested action before
 * proposed edits become durable corrections that override later extraction. */
export function reviewConversationPrompt(account: string, draft: string, message: string, proposed: InterpretedAnswer, resultingFile: unknown, opening = false): string {
  if (opening) return `${INTAKE_FILE_TAG} Review only this proposed reply to a client's first message. Background extraction runs separately. Check that the reply addresses the client's request in their language and refers accurately to their own words. Check every relationship and location pairing against the client’s words. A current home alone does not establish a tenancy or incident there. A town expressly connected to the rented property, disputed workplace or transaction does establish the location. When that town resolves the region, reject a repeated place question even if the background file has no location yet. The draft’s placeQuestion is conditional wording only. A possible case must stay possible and each allegation attributed. ${FOLLOW_UP_RULES} Supply a corrected reply if the proposal fails to address the user's request. Return {"accepted":true} for a good reply, or {"accepted":false,"reason":"specific issue","corrected":{"reply":"a natural reply grounded in the opening"}}. Do not return a case file or edits.
Review any suggested replies for the same case and language. ${SUGGESTED_REPLIES} Include them in any corrected response.\nCurrent case and outstanding details (data): ${draft}\nOpening message (data): ${JSON.stringify(message)}
Proposed reply and suggestions (data): ${JSON.stringify({reply: proposed.reply, suggestions: proposed.suggestions})}`;
  return `${INTAKE_FILE_TAG} Check this proposed case-file update against the source, independently. Return JSON {"accepted":true} if it accurately handles the message and stays within intake. Reject unsolicited legal or negotiation instructions. Otherwise return {"accepted":false,"reason":"one specific mistake","corrected":{"answer":null,"reply":"the corrected client-facing reply","edits":[]}}. Include all supported edits in corrected, with the same detail, value and literal evidence format as the proposal. Keep a correct edit or reply when only another part needs fixing.
${TERMS_DISPLAY}
Require each edit to be supported by the client's words and to change the field it is filed under. Allowed edit fields are ${QUESTION_DETAILS.join(", ")}. On every turn an acknowledgement of a fact the client has just stated is grounded directly in those words. No field edit is required to mention it; a claim that the system changed a field does require a matching edit. Only evaluate edits about the latest message; never reject a reply because a previous turn still awaits extraction. An anticipated claim must remain anticipated; an allegation stays attributed. The background reader maintains follow-up needs and timelines separately. Preserve earlier facts that still apply. Exclude unchanged facts from edits. Offers and recent developments belong under status. The other side's wishes, offers or payments do not establish the client's goal. Check roles, incident location, the meaning of each amount, uncertainty, and mentioned versus uploaded documents. Check that the reply addresses the client's request, only claims changes supported by the edits or the existing draft, and does not repeat an answered question. If the only purpose of a question is to have the client confirm an already supported fact or amount, remove the question. ${FOLLOW_UP_RULES} A straightforward correction or pause can end with an acknowledgement. Never treat assistant statements as evidence.
Review any suggested replies. ${SUGGESTED_REPLIES} Include them in a corrected response.\nEvaluate the proposed edits and resultingFile. A status edit appears in the file's facts list by design, as well as under status in the sidebar. The app applies literal replacements to prior client-sourced facts. Earlier conversation and documentary accounts retain what was originally said. The message "not received" establishes nonpayment only. The client may have accepted, refused or left an offer unanswered. Accept appropriate uncertainty. Do not require edits to unrelated fields or verbatim wording.
The opponents array is the active list. A spelling correction identifies the same person. A genuinely unknown participant remains in the people list. A corrected name may appear in the original transcript or in attributed documentary evidence. Check the active names in resultingFile for consistency. An unknown entry in the proposed people delta is a removal instruction when paired with a literal name replacement. The existing draft may still be empty while the background reader runs. Judge the changes introduced by this proposal. Do not reject it because unrelated information has not been extracted yet. The reply should address both a factual correction and any direct question or request to pause.
${JSON.stringify({ account, draft, message, proposed, resultingFile })}`;
}

/** An acknowledgement on its own needs an explicit reason when the file still shows an open question. */
export function parseConversationReview(raw: string): true | { feedback: string; corrected?: string } {
  try {
    const decision = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    if (decision.accepted === true) {
      return true;
    }
    if (decision.accepted === false && typeof decision.reason === "string" && decision.reason.trim()) {
      return { feedback: decision.reason.trim().slice(0, 1000), corrected: decision.corrected ? JSON.stringify(decision.corrected) : undefined };
    }
  } catch { /* An unreadable decision cannot approve an edit. */ }
  return { feedback: "Check the cited evidence, the chosen field and whether the message actually changes the draft." };
}


/** A reply may quote names or wording in another script from the client's own account. */
function conversationalLanguage(reply: string, language: PlanLanguage, text: string, context: string): boolean {
  const source = text + "\n" + context;
  const withoutQuotes = reply.replace(/[\p{Script=Cyrillic}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu,
    word => source.includes(word) && language !== "ko" ? "" : word);
  if (/[\p{Script=Cyrillic}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(withoutQuotes)) return false;
  return language === "ko" ? /[가-힣]/u.test(reply) : /[a-z]/iu.test(withoutQuotes) && !/[가-힣]/u.test(withoutQuotes);
}

export function parseTurn(raw: string, text: string, language: PlanLanguage, context: string, knownPeople = context, conversation = false, openingRead = false): InterpretedAnswer | null {
  try {
    const p = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const contains = (source: string, value: string) => source.toLowerCase().includes(value.toLowerCase());
    if (openingRead && p && typeof p === "object") p.edits = [];
    if (!p || !Array.isArray(p.edits) || p.edits.length > QUESTION_DETAILS.length) return null;
    // A free message can never answer a queued question. Some providers duplicate the spoken
    // reply in the legacy answer slot. Discard that slot before interpreting any edits.
    if (conversation) {
      p.answer = null;
      delete p.followUp;
      for (const edit of p.edits) {
        if (!edit || typeof edit !== "object") continue;
        // The reviewer sometimes uses the case file's human-facing field name or nests the town.
        // Apply the same source and place checks below to either representation.
        if (edit.detail === undefined && typeof edit.field === "string") edit.detail = edit.field;
        if (edit.detail === "where") edit.detail = "place";
      }
      const locations = p.edits.filter((e: FactEdit) => e?.detail === "place");
      if (locations.length === 1 && !p.town) p.town = locations[0].town;
      // Some providers emit the participants as a sibling JSON object. If there is
      // exactly one possible owner, validate those roles as part of its cited edit.
      const participantEdits = p.edits.filter((e: FactEdit) => e?.detail === "otherSide" || e?.detail === "witnesses");
      const detached = p.edits.filter((e: FactEdit) => e && Object.keys(e).length === 1 && Array.isArray(e.people));
      if (participantEdits.length === 1 && !participantEdits[0].people) {
        if (detached.length === 1 && p.people === undefined) {
          participantEdits[0].people = detached[0].people;
          p.edits = p.edits.filter((e: FactEdit) => e !== detached[0]);
        } else if (!detached.length && Array.isArray(p.people)) participantEdits[0].people = p.people;
      }
    }
    if (p.answer !== null && !(short(p.answer, 1500) && contains(text, p.answer))) return null;
    if (conversation && (p.answer !== null || !short(p.reply, 1500) || p.followUp)) return null;
    if (p.reply != null && !(short(p.reply, conversation ? 1500 : 400) && (conversation ? conversationalLanguage(p.reply, language, text, context) : fitsLanguage(p.reply, language)))) return null;
    if ((!p.answer || p.edits.length) && !p.reply) return null;
    const edits: FactEdit[] = [];
    for (const e of p.edits) {
      // The background reader owns these derived lists. A suggestion to reword an open
      // question must not discard a separately supported correction to a case fact.
      if (conversation && ["possibleNextDetails", "missing", "timeline", "facts", "summary"].includes(e?.detail)) continue;
      if (!e || !QUESTION_DETAILS.includes(e.detail) || typeof e.value !== "string" || e.value.length > 1500) return null;
      if (e.answersQuestion !== undefined && typeof e.answersQuestion !== "boolean") return null;
      if ((conversation || e.answersQuestion === true) && !(short(e.evidence, 1500) && contains(text, e.evidence))) return null;
      if (conversation) {
        const amountsIn = (value: string) => (value.match(MONEY_LITERAL) ?? []).map(moneyKey);
        const sourcedAmounts = new Set(amountsIn(`${context}\n${text}`));
        if (amountsIn(e.value).some((amount) => !sourcedAmounts.has(amount))) return null;
      }
      if (conversation && isGapChoice(e.evidence.trim())) continue;
      if (e.detail === "status" && (isIntakeAside(e.value) || (typeof e.evidence === "string" && isIntakeAside(e.evidence)))) continue;
      const edit: FactEdit = { detail: e.detail, value: e.value.trim(), ...(typeof e.evidence === "string" && { evidence: e.evidence }), ...(e.answersQuestion !== undefined && { answersQuestion: e.answersQuestion }) };
      if (e.detail === "otherSide" || e.detail === "witnesses") {
        if (!Array.isArray(e.people) || !e.people.length || e.people.length > 40) return null;
        edit.people = [];
        for (const person of e.people) {
          if (!person || !short(person.name, 150) || !contains(`${knownPeople}\n${text}`, person.name) ||
              !["client", "opponent", "witness", "other", "unknown"].includes(person.kind)) return null;
          if (person.kind === "opponent" && introducesSelf(text, person.name)) return null;
          edit.people.push({ name: person.name.trim(), kind: person.kind });
        }
        // The row is derived from the same classifications as the intake, including an empty list.
        edit.value = edit.people.filter((p) => p.kind === (e.detail === "otherSide" ? "opponent" : "witness")).map((p) => p.name).join(", ");
      }
      if (e.replace) {
        if (short(e.replace.before, 150) && short(e.replace.after, 150) && contains(context, e.replace.before) && contains(text, e.replace.after)) {
          edit.replace = { before: e.replace.before, after: e.replace.after };
        } else if (!conversation) return null;
        else {
          // An extractor sometimes wraps a literal correction in paraphrased sentences. Only
          // propagate an unambiguous currency literal explicitly contrasted in this message.
          const money = (s: unknown) => typeof s === "string" ? s.match(MONEY_LITERAL) ?? [] : [];
          const before = money(e.replace.before), after = money(e.replace.after);
          if (before.length === 1 && after.length === 1 && before[0] !== after[0] && contains(context, before[0]!) && contains(text, before[0]!) && contains(text, after[0]!)) {
            edit.replace = { before: before[0]!, after: after[0]! };
          }
        }
      }
      edits.push(edit);
    }
    let followUp: QuestionPrompt | undefined;
    if (p.followUp) {
      const f = p.followUp;
      if (!p.answer || !short(f.question, 240) || !fitsLanguage(f.question, language)) return null;
      followUp = { question: f.question, why: short(f.why, 200) && fitsLanguage(f.why, language) ? f.why : "",
        chips: Array.isArray(f.chips) ? f.chips.filter((s: unknown) => short(s, 40) && fitsLanguage(s, language, "chip")).slice(0, 4) : [] };
    }
    const validTown = isLocalityName(p.town) || (!conversation && short(p.town, 100) && /^[\p{L}\p{M}\d .'’()-]+$/u.test(p.town));
    const town = validTown && contains(text, p.town) ? p.town.trim() : undefined;
    const ukJurisdiction = town && ["England and Wales", "Scotland", "Northern Ireland"].includes(p.ukJurisdiction) ? p.ukJurisdiction as string : undefined;
    // Checked against the question's context too: an answer can confirm an amount the story gave.
    const value = p.answer ? rewordingOf(p.value, p.answer, `${context}\n${text}`) : undefined;
    return { answer: p.answer?.trim() || null, ...(value && fitsLanguage(value, language) && { value }), town, ukJurisdiction, edits, reply: p.reply?.trim(), followUp,
      ...(conversation ? { suggestions: helpSuggestions(p.reply, p, language, text, context) } : {}) };
  } catch {
    return null;
  }
}

function mentionsLiteral(text: string, literal: string): boolean {
  const amounts = literal.match(MONEY_LITERAL);
  if (amounts?.[0] === literal) return (text.match(MONEY_LITERAL) ?? []).some(value => moneyKey(value) === moneyKey(literal));
  if (!literal) return false;
  const escaped = literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

function participantNamePattern(name: string): RegExp {
  const literal = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Korean names may carry a grammatical particle. Match a whole name in other scripts.
  const end = /[가-힣]$/u.test(name) ? "(?=(?:이|가|은|는|을|를|과|와|의|에게|한테|으로|로|님)?(?:[^\\p{L}\\p{N}]|$))" : "(?![\\p{L}\\p{N}])";
  return new RegExp("(?<![\\p{L}\\p{N}])" + literal + end, "giu");
}

// Generated follow-up questions have no source IDs. A number alone cannot identify which
// expense or quantity they ask about when a correction has a reviewed source quote.
export function correctionPromptMatches(edit: FactEdit, prompt: string, legacyField: boolean): boolean {
  if (!edit.replace) return false;
  if (edit.previous === undefined) return legacyField;
  if (!edit.previous || !mentionsLiteral(prompt, edit.replace.before)) return false;
  const anchorWords = edit.previous.quote.toLowerCase().replace(edit.replace.before.toLowerCase(), " ").match(/\p{L}{3,}/gu) ?? [];
  const promptWords = new Set(prompt.toLowerCase().match(/\p{L}{3,}/gu) ?? []);
  return anchorWords.some(word => !/^(?:the|for|and|was|were|with|this|that|have|had|from|they|paid|been|what|how|ang|mga|para|siya|ako|ito|iyon|may|입니다|했습니다)$/u.test(word) &&
    promptWords.has(word));
}
/** Current client-confirmed readings, with each correction linked to the actual client message.
 * Apply after extraction as well as on reads so a job started before the correction cannot undo it. */
export function applyFactEdits(intake: CaseIntake, turns: QuestionTurn[], messageOrder?: Map<string, number>, caseTitle?: string): CaseIntake {
  const fields = intake.formFields ?? deriveFormFields({
    people: intake.people ?? [], goals: intake.goals ?? [], timeline: intake.timeline ?? [],
    typeOfAction: [], venue: null, relationship: [], roleAndTerms: [], reasonGiven: [],
  });
  const fieldOf: Partial<Record<QuestionDetail, "roleAndTerms" | "relationship" | "clientGoals" | "reasonGiven" | "currentStatus">> = {
    terms: "roleAndTerms", relationship: "relationship", goal: "clientGoals", reasonGiven: "reasonGiven", status: "currentStatus",
  };
  const statusIds = new Set(turns.filter((t) => t.messageId && t.edits?.some((e) => e.detail === "status")).map((t) => editId(t.messageId!, "status")));
  const replacements = turns.flatMap(turn => (turn.edits ?? []).flatMap(edit => turn.messageId && edit.replace
    ? [{ messageId: turn.messageId, ...edit.replace }] : []));
  const describesCorrection = (text: string, sources: CaseIntake["facts"][number]["sources"]) => replacements.some(change =>
    sources.some(s => s.messageId === change.messageId) && mentionsLiteral(text, change.before) && mentionsLiteral(text, change.after));
  // Superseding one's own estimate resolves that discrepancy. Independent evidence can still disagree.
  intake.conflicts = (intake.conflicts ?? []).filter(c => !c.sources.every(isClientAccount) || !describesCorrection(c.description, c.sources));
  const towns = turns.flatMap(turn => (turn.edits ?? []).flatMap(edit => edit.detail === "place" && edit.town ? [edit.town] : []));
  const townChangedInTitle = towns.slice(0, -1).some(town => town !== towns.at(-1) && caseTitle && mentionsLiteral(caseTitle, town));
  if (caseTitle && (townChangedInTitle || replacements.some(change => mentionsLiteral(caseTitle, change.before)))) {
    intake.useCaseAreaForBriefTitle = true;
  }
  // What the reading itself cited, before replaying corrections adds their messages to the items they change.
  const citedByReading = new Map<object, Set<string>>();
  for (const list of [fields.roleAndTerms, fields.relationship, fields.clientGoals, fields.reasonGiven, fields.currentStatus]) {
    for (const i of list ?? []) citedByReading.set(i, new Set(i.sources.flatMap(s => s.kind === "CLIENT" && s.messageId ? [s.messageId] : [])));
  }
  // A later correction names earlier spellings only to retire them. It brings someone back
  // only when one of its accepted edits gives that person a role.
  const rolesGiven = new Map<string, Set<string>>();
  for (const turn of turns) if (turn.messageId && turn.edits?.length) {
    const named = rolesGiven.get(turn.messageId) ?? new Set<string>();
    for (const edit of turn.edits) for (const p of edit.people ?? []) if (p.kind !== "unknown") named.add(p.name.toLowerCase());
    rolesGiven.set(turn.messageId, named);
  }
  for (const turn of turns) {
    if (!turn.messageId) continue;
    const source = { kind: "CLIENT" as const, messageId: turn.messageId, documentId: null, documentName: null, page: null };
    const position = messageOrder?.get(turn.messageId);
    const fromLaterMessage = (item: { sources: typeof intake.facts[number]["sources"] }) => position !== undefined &&
      item.sources.some(s => s.kind === "CLIENT" && s.messageId && (messageOrder?.get(s.messageId) ?? -1) > position);
    const namedLater = (person: IntakePerson) => position !== undefined && person.sources.some(s => s.kind === "CLIENT" && s.messageId &&
      (messageOrder?.get(s.messageId) ?? -1) > position && (rolesGiven.get(s.messageId)?.has(person.name.toLowerCase()) ?? true));
    for (const saved of coalesceConversationFacts(turn.edits ?? [])) {
      if (saved.detail === "status" && (isIntakeAside(saved.value) || (saved.evidence && isIntakeAside(saved.evidence)))) continue;
      if (saved.detail === "fact") {
        const identity = createHash("sha256").update(JSON.stringify([turn.messageId, saved.value])).digest("hex").slice(0, 20);
        intake.facts = intake.facts.filter(f => f.id !== identity);
        if (saved.previous) {
          const previous = saved.previous;
          intake.facts = intake.facts.flatMap(f => {
            if (!f.sources.length || !f.sources.every(s => accountId(s) === previous.messageId)) return [f];
            if (f.text === previous.quote) return [];
            // Some older statements wrap several independent sentences in a single fact. A
            // reviewed withdrawal removes only its exact sentence from the original client's record.
            const sentences = sourceSentences(f.text);
            if (!sentences.includes(previous.quote) || sentences.filter(s => s === previous.quote).length !== 1) return [f];
            return sentences.filter(s => s !== previous.quote).map(text => ({ ...f, text, display: undefined,
              id: createHash("sha256").update(JSON.stringify([previous.messageId, text])).digest("hex").slice(0, 20),
              sources: f.sources.map(s => ({ ...s, quote: text })) }));
          });
        }
        intake.facts.push({ id: identity, text: saved.value, sources: [{ ...source, quote: saved.evidence }] });
        continue;
      }
      const edit: FactEdit = saved.detail === "terms"
        ? resolveTermsEdit(saved, (fields.roleAndTerms ?? []).filter(i => !fromLaterMessage(i)), turn.messageId)
        : resolveParticipantEdit(saved, intake.people);
      if (edit.detail === "fact") continue;
      const citedSource = edit.evidence ? { ...source, quote: edit.evidence } : source;
      const item: IntakeItem = { id: editId(turn.messageId, edit.detail), text: edit.value, sources: [citedSource] };
      const key = fieldOf[edit.detail];
      const originalField = key ? fields[key] ?? [] : [];
      const removed = new Set<CaseIntake["facts"][number]>();
      if (edit.replace) {
        const { before, after } = edit.replace;
        const expression = before.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const literal = new RegExp(`${/^\d/.test(before) ? "(?<!\\d)" : ""}${expression}${/\d$/.test(before) ? "(?!\\d|[.,]\\d)" : ""}`, "g");
        const rename = edit.people?.some(p => p.name === after);
        const namePattern = rename ? participantNamePattern(before) : null;
        const lists = [intake.facts, intake.timeline, fields.timeline, intake.storySoFar, intake.goals, fields.clientGoals,
          fields.roleAndTerms, fields.relationship, fields.reasonGiven, fields.currentStatus];
        const moneyEdit = edit.detail === "terms" && before.match(MONEY_LITERAL)?.[0] === before;
        // Look across the case file: a separate fee can be present only in facts or events.
        // Include the already-corrected item so reopening cannot apply its edit to another fee.
        const readings = new Set<string>();
        if (moneyEdit) for (const list of lists) for (const old of list ?? []) {
          if (fromLaterMessage(old) || !old.sources.length || !old.sources.every(isClientAccount)) continue;
          if (mentionsLiteral(old.text, before) || (old.sources.some(s => s.messageId === source.messageId) && mentionsLiteral(old.text, after))) {
            readings.add(old.text.toLowerCase());
          }
        }
        const otherUseOfAmount = moneyEdit && (readings.size > 1 || mentionsLiteral(edit.value, before));
        const corrected = (text: string) => {
          if (namePattern ? text.includes(after) : mentionsLiteral(text, after)) return text;
          const updated = text.replace(namePattern ?? literal, () => after);
          // When the old amount still applies to a separate charge, a numeric match
          // alone cannot transfer that correction to another dated event or payment.
          return otherUseOfAmount && !edit.value.toLowerCase().includes(updated.toLowerCase()) ? text : updated;
        };
        const legacyMatches = originalField.filter(old => !fromLaterMessage(old) && old.sources.length === 1 &&
          accountId(old.sources[0]) && corrected(old.text) !== old.text);
        const prior = edit.previous === undefined && legacyMatches.length === 1
          ? { messageId: accountId(legacyMatches[0]!.sources[0])!, quote: legacyMatches[0]!.text } : edit.previous;
        const formerSources = rename ? intake.people.filter(p => p.name.toLowerCase() === before.toLowerCase())
          .flatMap(person => person.sources.filter(isClientAccount).map(accountId)) : [];
        // A reviewed correction names the claim it replaces. A single source message may describe
        // multiple expenses or events, so match its claim as well as its owner. An older correction
        // without that quote replaces the earlier client account wherever it appears.
        const identifies = (old: CaseIntake["facts"][number]) =>
          !!prior && old.sources.length > 0 && old.sources.every(s => accountId(s) === prior.messageId) &&
            (old.text === prior.quote || old.sources.every(s => s.quote === prior.quote)) ||
          rename && old.text.toLowerCase() === before.toLowerCase() && old.sources.length > 0 &&
            old.sources.every(s => isClientAccount(s) && formerSources.includes(accountId(s))) ||
          !prior && old.sources.length > 0 && old.sources.every(isClientAccount);
        // Only replace an earlier client account. A document keeps the wording it supplied.
        for (const list of lists) {
          for (const old of list ?? []) {
            // The shown wording names people the clause may only call "he", so it is corrected on its own.
            const display = "display" in old && old.display ? corrected(old.display) : undefined;
            const changed = old.text !== corrected(old.text) || (display !== undefined && display !== (old as IntakeItem).display);
            if (identifies(old) && !fromLaterMessage(old) && !describesCorrection(old.text, old.sources) && changed) {
              removed.add(old);
              const reworded = old.text !== corrected(old.text);
              old.text = corrected(old.text);
              // A wording that gives the old detail in another form ("20,000,000원" for "2천만 원") can't be corrected.
              if (display !== undefined) (old as IntakeItem).display =
                reworded && display === (old as IntakeItem).display && !mentionsLiteral(display, after) ? undefined : display;
              old.sources = [...old.sources.filter((s) => s.messageId !== source.messageId), source];
            }
          }
        }
        for (const gap of intake.missing ?? []) {
          if (!correctionPromptMatches(edit, gap.question + " " + gap.why, legacyMatches.length === 1 || !prior)) continue;
          gap.question = corrected(gap.question);
          gap.why = corrected(gap.why);
        }
      }
      for (const change of edit.people ?? []) {
        const existing = intake.people.filter((p) => p.name.toLowerCase() === change.name.toLowerCase());
        if (!existing.length) intake.people.push({ ...item, name: change.name, kind: change.kind, role: change.kind, text: change.kind, id: `${item.id}-${change.name}` });
        for (const person of existing) {
          if (namedLater(person)) continue;
          const previousKind = participantKind(person);
          const renamedTo = change.kind === "unknown" && edit.replace?.before.toLowerCase() === person.name.toLowerCase() ? edit.replace.after : null;
          if (previousKind !== change.kind || renamedTo) {
            const documents = person.sources.filter((s) => s.kind === "DOCUMENT");
            if ((previousKind !== "unknown" || renamedTo) && documents.length) {
              const id = `${item.id}-${person.id}`;
              const description = renamedTo ? `${person.name} (document). ${renamedTo} (client).` : `${person.name}: ${person.role} (document). ${change.kind} (client).`;
              if (!intake.conflicts.some((c) => c.id === id)) intake.conflicts.push({ id, description, sources: [...documents.map((s) => ({ ...s })), source] });
            }
            person.role = change.kind;
            person.text = change.kind;
          }
          person.kind = change.kind;
          if (!person.sources.some((s) => s.messageId === source.messageId)) person.sources.push(citedSource);
        }
      }
      if (edit.replace && edit.people?.some(p => p.name === edit.replace!.after)) {
        const former = edit.replace.before.toLowerCase();
        intake.people = intake.people.filter(p => p.name.toLowerCase() !== former ||
          participantKind(p) !== "unknown" || namedLater(p));
      }
      if (key) {
        // A document can disagree with the client. Keep its independently sourced account.
        const prior = fields[key] ?? [];
        const documents = prior.filter(i => i.sources.some(s => s.kind === "DOCUMENT"));
        // A reading that cites the correction itself was written with it: its items are as
        // current as the edit, and worded for the case file. Otherwise the edit stands in.
        // An edit's value stands for the whole field, so a reading that read it stands as a whole too.
        const read = prior.some(i => !documents.includes(i) && !!citedByReading.get(i)?.has(turn.messageId!));
        const reading = read ? prior.filter(i => !documents.includes(i)) : [];
        const newer = read ? [] : prior.filter(i => !documents.includes(i) && i.id !== item.id &&
          (fromLaterMessage(i) || edit.replace && !removed.has(i)));
        const current = read ? reading : edit.value ? [item] : [];
        const seen = new Set<string>();
        fields[key] = [...documents, ...current, ...newer].filter(i => {
          const wording = (i.display ?? i.text).trim().toLowerCase();
          return !seen.has(wording) && !!seen.add(wording);
        });
        if (key === "clientGoals") intake.goals = fields.clientGoals;
      }
      if (edit.detail === "place") {
        fields.venue = edit.value || null;
        if (edit.town !== undefined) fields.incidentTown = edit.town ? { ...item, text: edit.town, correctionMessageId: turn.messageId } : null;
      }
      if (edit.detail === "status") {
        intake.facts = intake.facts.filter((f) => !statusIds.has(f.id));
        if (edit.value) intake.facts.push(item);
      }
    }
  }
  const keepCaseFact = (item: CaseIntake["facts"][number]) => !isIntakeAside(item.text) || item.sources.some(s => s.kind !== "CLIENT");
  if (fields.currentStatus) fields.currentStatus = fields.currentStatus.filter(keepCaseFact);
  if (intake.facts) intake.facts = intake.facts.filter(keepCaseFact);
  const rebuilt: IntakeFormFields = deriveFormFields({
    people: intake.people ?? [], timeline: fields.timeline ?? [], goals: fields.clientGoals ?? [], typeOfAction: fields.typeOfAction ?? [],
    venue: fields.venue, relationship: fields.relationship ?? [], roleAndTerms: currentTerms(fields.roleAndTerms ?? [], messageOrder), reasonGiven: fields.reasonGiven ?? [],
    currentStatus: fields.currentStatus,
  });
  intake.formFields = { ...fields, ...rebuilt };
  return intake;
}
