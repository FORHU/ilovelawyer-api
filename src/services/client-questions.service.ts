import { visibleIntakeReplies } from "../utils/intake-reply-choices";
import { siteDay } from "../utils/client-site-day";
import prisma from "../lib/prisma";
import ClientCaseSvc, { type ClientCaseChanges, type ClientWorkspace } from "./client-case.service";
import CaseAccess from "../utils/case-access";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import ClientIntakeSvc from "./client-intake.service";
import CaseQuestionsRepo, { type CaseQuestionsRow } from "../repositories/case-questions.repository";
import type { ClientCaseRow } from "../repositories/client-case.repository";
import type { CaseIntake } from "../types/client-intake";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { assertClientIntakeOpen, clientAiUnlimited } from "../constants/client-sites.constants";
import { chatDocumentContext } from "./intake-document-context";
import { INTAKE_FILE_TAG, caseDetailsBlock, intakeFacts, introducesSelf, isIntakeAside, parseIncidentTown } from "../utils/client-intake-extract";
import LlmUsageRepo from "../repositories/llm-usage.repository";
import { CLIENT_INTAKE_AI_BUDGET_USD } from "../config";
import { randomUUID } from "crypto";
import { reviewPartyRoles } from "./intake-party-review";
import { caseBasics } from "../utils/client-intake-basics";
import { isClientAccount } from "../utils/intake-form-note";
import { answerPrompt, applyFactEdits, correctionPromptMatches, FOLLOW_UP_RULES, SUGGESTED_REPLIES, conversationPrompt, parseConversationReview, reviewConversationPrompt, parseTurn, resolveCaseEdit, resolveParticipantEdit, type FactEdit, type QuestionTurn, type InterpretedAnswer } from "../utils/client-question-turn";
import { CASE_FACT_WORDING, correctedTermsValue, rewordingOf } from "../utils/intake-money";
import {
  QUESTION_PLAN_VERSION,
  buildQuestionsPrompt,
  capQuestions,
  conversationLines,
  followUpId,
  openDetails,
  parseQuestionsReply,
  languageOf,
  LANGUAGE_NAME,
  plannedFollowUp,
  townQuestion,
  ukPlaceQuestion,
  ukPlaceChipOf,
  ukTownGeography,
  singleUkTown,
  defaultPrompt,
  type PlanLanguage,
  type PlannedQuestion,
  type QuestionDetail,
  type QuestionPlan,
  type QuestionPrompt,
} from "../utils/client-questions-plan";
import IntakeChatSvc from "./intake-chat.service";
import { CLIENT_CASE_WHERE_MAX_LENGTH } from "../constants/client-case.constants";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

/** A list still marked as being written after this long was abandoned (the server stopped mid-way):
 * the next start writes it again. */
const PLANNING_STALE_MS = 2 * 60 * 1000;

/** The question the client is on, as the screen shows it. */
export interface QuestionView {
  /** The detail's id, or its follow-up's (followUpId). Sent back with the answer. */
  id: string;
  detail: QuestionDetail;
  question: string;
  why: string;
  chips: string[];
  /** A follow-up within the same detail: it doesn't move the progress bar. */
  followUp: boolean;
}

/** Where a case's questions are: what the Questions screen draws. */
export interface QuestionsState {
  status: "OPEN" | "DONE";
  /** Fixed when the list is written: the "M" in "N of M details". 0 when nothing needed asking. */
  total: number;
  answered: number;
  skipped: number;
  /** The next question; null once done. */
  current: QuestionView | null;
  /** The questions already dealt with, oldest first, to redraw the thread on coming back. */
  history: Omit<QuestionTurn, "edits">[];
  correctedDetails?: Partial<Record<QuestionDetail, string>>;
  messages?: { id: string; role: "user" | "assistant"; text: string; suggestions?: string[] }[];
}

/** The question the client is on: the open detail's own, or its follow-up once that's been asked. */
function currentOf(question: PlannedQuestion): QuestionView {
  const follow = question.followUp?.status === "OPEN" ? question.followUp : null;
  return follow
    ? { id: followUpId(question.detail), detail: question.detail, question: follow.question, why: follow.why, chips: follow.chips, followUp: true }
    : { id: question.id, detail: question.detail, question: question.question, why: question.why, chips: question.chips, followUp: false };
}

export function stateOf(row: Pick<CaseQuestionsRow, "status" | "total" | "plan">): QuestionsState {
  const questions = row.plan?.questions ?? [];
  const next = questions.find((q) => q.status === "OPEN");
  const history = row.plan?.turns ?? legacyHistory(questions);
  const current = next ? currentOf(next) : null;
  if (current && history.at(-1)?.clarification && history.at(-1)?.id === current.id) current.chips = [];
  const correctedDetails: Partial<Record<QuestionDetail, string>> = {};
  const termsValue = (value: string, replace?: FactEdit["replace"]) => correctedTermsValue(value, correctedDetails.terms?.split(" · ") ?? [], replace);
  for (const turn of history) {
    const detail = turn.id.split(".")[0] as QuestionDetail;
    const terms = detail === "terms" && (turn.value === undefined ? turn.answer : turn.value);
    const corrected = terms && termsValue(terms);
    if (corrected) correctedDetails.terms = corrected;
    else if (turn.value && detail in correctedDetails) correctedDetails[detail] = turn.value;
    for (const edit of turn.edits ?? []) {
      if (edit.detail === "status" && (isIntakeAside(edit.value) || (edit.evidence && isIntakeAside(edit.evidence)))) continue;
      if (edit.detail !== "fact") correctedDetails[edit.detail] = edit.detail === "terms" ? termsValue(edit.value, edit.replace) ?? edit.value : edit.value;
    }
  }
  for (const q of questions) if (q.storyAnswer) {
    const value = q.storyAnswer.value;
    correctedDetails[q.detail] = q.detail === "terms" ? termsValue(value) ?? value : value;
  }
  return {
    status: row.status === "DONE" || !next ? "DONE" : "OPEN",
    total: row.total,
    answered: questions.filter((q) => q.status === "ANSWERED").length,
    skipped: questions.filter((q) => q.status === "SKIPPED").length,
    current,
    history: history.filter((turn) => turn.id !== "conversation").map(({ edits, ...turn }) => turn),
    ...(Object.keys(correctedDetails).length && { correctedDetails }),
  };
}

function legacyHistory(questions: PlannedQuestion[]): QuestionTurn[] {
  const history: QuestionTurn[] = [];
  for (const q of questions) {
    // Asked and dealt with: answered (maybe waiting on its follow-up), or skipped.
    if (q.status === "OPEN" && q.answer === null) continue;
    history.push({ id: q.id, question: q.question, why: q.why, answer: q.answer, skipped: q.answer === null });
    const follow = q.followUp;
    if (follow && follow.status !== "OPEN") {
      history.push({ id: followUpId(q.detail), question: follow.question, why: follow.why, answer: follow.answer, skipped: follow.answer === null });
    }
  }
  return history;
}

function revisePending(plan: QuestionPlan, edits: FactEdit[], workspace: ClientWorkspace) {
  for (const edit of edits) {
    const target = plan.questions.find((q) => q.detail === edit.detail);
    if (target) delete target.storyAnswer;
    for (const q of plan.questions.filter((q) => q.status === "OPEN")) {
      if (q.detail === edit.detail && edit.value && edit.answersQuestion) {
        if (q.followUp?.status === "OPEN") Object.assign(q.followUp, { answer: edit.value, status: "ANSWERED" });
        else q.answer = edit.value;
        q.status = "ANSWERED";
        continue;
      }
      const matches = (prompt: QuestionPrompt) => correctionPromptMatches(edit,
        [prompt.question, prompt.why, ...prompt.chips].join(" "), q.detail === edit.detail);
      if (edit.replace && matches(q)) {
        const { before, after } = edit.replace;
        q.followUps = Object.fromEntries(Object.entries(q.followUps).map(([chip, prompt]) => [chip.split(before).join(after), prompt]));
      }
      const prompts: QuestionPrompt[] = [q, ...Object.values(q.followUps)];
      if (q.followUp?.status === "OPEN") prompts.push(q.followUp);
      for (const p of prompts) {
        if (edit.replace && matches(p)) {
          const { before, after } = edit.replace;
          p.question = p.question.split(before).join(after);
          p.why = p.why.split(before).join(after);
          p.chips = p.chips.map((chip) => chip.split(before).join(after));
        }
        if (q.detail !== "place" && edit.people?.some((person) => person.kind === "client" && p.question.toLowerCase().includes(person.name.toLowerCase()))) {
          Object.assign(p, defaultPrompt(q.detail, plan.language ?? "en", workspace.tenantCode));
        }
      }
    }
  }
}

export function recordConversationEdits(plan: QuestionPlan, workspace: ClientWorkspace, text: string, messageId: string, edits: FactEdit[]) {
  plan.turns ??= legacyHistory(plan.questions);
  revisePending(plan, edits, workspace);
  plan.turns.push({ id: "conversation", question: "", why: "", answer: text, skipped: false, messageId, edits });
}

function resume(row: CaseQuestionsRow, tenant: string, c: { ukJurisdiction: string | null; outsideUk: boolean }) {
  const plan = row.plan;
  if (tenant !== "UK" || plan?.version !== 1) return row;
  const place = plan.questions.find((q) => q.detail === "place");
  if (place?.status !== "ANSWERED" || !place.answer || place.chips.includes(place.answer)) return row;
  plan.turns = legacyHistory(plan.questions);
  const bad = plan.turns.find((t) => t.id === "place")!;
  bad.value = c.ukJurisdiction || (c.outsideUk ? "Outside the UK" : null);
  if (!c.ukJurisdiction && !c.outsideUk) {
    Object.assign(place, { status: "OPEN", answer: null, followUp: null });
    row.status = "OPEN";
  }
  plan.version = 2;
  return row;
}

/** How the client gave an answer. */
export type AnswerVia = "tap" | "typed" | "voice";

/** What a skipped question records as the client's words, unless the app sends them in the client's
 * own language. */
export const DEFAULT_SKIP_TEXT = "I'm not sure.";

function planningChanged(): HttpError {
  return new HttpError("The case changed while its questions were being prepared. Try again.", 409, "QUESTIONS_PREPARING");
}

function useKnownTown(plan: QuestionPlan, place: PlannedQuestion, town: string) {
  delete plan.proposedTown;
  plan.knownTown = town;
  Object.assign(place, ukPlaceQuestion(), { question: `Which part of the UK is ${town} in?` });
}

function hasPlace(row: ClientCaseRow, tenant: string): boolean {
  return tenant === "UK" ? row.outsideUk || !!(row.jurisdiction && row.ukJurisdiction) : !!row.jurisdiction;
}

function useKnownPlace(plan: QuestionPlan, place: PlannedQuestion, row: ClientCaseRow) {
  if (row.jurisdiction && !row.ukJurisdiction) useKnownTown(plan, place, row.jurisdiction);
  else if (row.ukJurisdiction && !row.jurisdiction && !place.followUp) {
    const town = ukPlaceQuestion().followUps[row.ukJurisdiction];
    if (town) place.followUp = { ...town, status: "OPEN", answer: null };
  }
}

/**
 * The Questions step after a client's story (the new-client flow, step 3): the details the case still
 * needs, asked one at a time. The list is written once. Free-text replies can answer the current
 * question, correct the client's account, or request clarification.
 *
 * The call counts toward the case's AI usage like the intake reading.
 */
async function readConversation(caseId: string) {
  const [thread, row] = await Promise.all([IntakeChatRepo.listByCase(caseId), CaseQuestionsRepo.find(caseId)]);
  const messages = thread.flatMap((m) => m.role === "user" || m.role === "assistant" ? [{ id: m.id, role: m.role, text: m.content, ...(m.role === "assistant" ? { suggestions: visibleIntakeReplies(m.suggestions ?? []) } : {}) }] : []);
  const plan = row?.plan ?? { version: QUESTION_PLAN_VERSION, questions: [], dropped: [] };
  const state: QuestionsState = { ...stateOf({ plan, total: plan.questions.length, status: "DONE" }), current: null, history: [], messages };
  return { thread, row, plan, messages, state };
}

type ConversationInput = { after: string | null; text: string };

/** Only structured edits have a corresponding case-file projection. Keep later manual
 * answers from older question plans, and serve structured corrections from the same
 * file as GET /intake so a stale display string cannot supersede a later correction. */
async function currentFactRows(workspace: ClientWorkspace, caseId: string, state: QuestionsState, plan: QuestionPlan) {
  const corrected = state.correctedDetails;
  if (!corrected) return state;
  const structured = new Set<QuestionDetail>();
  for (const turn of plan.turns ?? []) {
    if (turn.value) structured.delete(turn.id.split(".")[0] as QuestionDetail);
    for (const edit of turn.edits ?? []) if (edit.detail !== "fact") structured.add(edit.detail);
  }
  for (const question of plan.questions) if (question.storyAnswer) structured.delete(question.detail);
  if (!structured.size) return state;
  const { formFields } = await ClientIntakeSvc.get(workspace, caseId);
  const textFields = { relationship: formFields.relationship, terms: formFields.roleAndTerms, status: formFields.currentStatus,
    goal: formFields.clientGoals, reasonGiven: formFields.reasonGiven };
  for (const detail of structured) {
    if (corrected[detail] === undefined) continue;
    if (detail === "otherSide" && formFields.opponents) corrected.otherSide = formFields.opponents.map(p => p.name).join(", ");
    if (detail === "witnesses" && formFields.witnesses) corrected.witnesses = formFields.witnesses.map(p => p.name).join(", ");
    if (detail in textFields) {
      const items = textFields[detail as keyof typeof textFields];
      if (items) corrected[detail] = items.filter(i => i.sources.every(isClientAccount)).map(i => i.text).join(" · ");
    }
  }
  return state;
}

function alreadySaved(messages: NonNullable<QuestionsState["messages"]>, after: string | null, text: string) {
  const index = after === null ? -1 : messages.findIndex((m) => m.id === after);
  const next = messages[index + 1];
  return (after === null || index >= 0) && next?.role === "user" && next.text === text && messages[index + 2]?.role === "assistant";
}

export default class ClientQuestionsSvc {
  /** Free story intake and the Interview share the case transcript. Only clients using the
   * legacy question UI attach their message to a planned question. */
  static async conversation(workspace: ClientWorkspace, userId: string, caseId: string, input?: ConversationInput): Promise<QuestionsState> {
    assertClientIntakeOpen(workspace.tenantCode);
    const c = await ClientCaseSvc.load(workspace, caseId);
    const { thread, row, messages, plan, state } = await readConversation(caseId);
    const last = messages.at(-1);
    const after = last?.id ?? null;
    const text = input ? maskResidentNumbers(input.text, workspace.tenantCode) : last?.text;
    if (input && input.after !== after) {
      if (text && alreadySaved(messages, input.after, text)) return currentFactRows(workspace, caseId, state, plan);
      throw new HttpError("Your conversation has changed. Please try again.", 409, "QUESTION_NOT_CURRENT");
    }
    // Only the unpaired Story entry needs an opening reply. Never manufacture an answer to a
    // cancelled Interview turn or an old conversation while the client is reopening the case.
    if (!text) return state;
    if (!input && (messages.length !== 1 || last?.role !== "user" || thread.find((m) => m.id === after)?.replyStatus != null)) {
      if (last?.role === "assistant") await ClientIntakeSvc.scheduleAuto(caseId, userId, "questions");
      return currentFactRows(workspace, caseId, state, plan);
    }
    if (row && !row.plan) throw planningChanged();
    if (await IntakeChatRepo.hasPendingTurn(caseId)) throw new HttpError("A reply is being written.", 409, "TURN_IN_PROGRESS");
    if (!clientAiUnlimited(workspace.tenantCode) && await LlmUsageRepo.sumCostUsd(caseId) >= CLIENT_INTAKE_AI_BUDGET_USD) {
      if (!input) return state;
      throw new HttpError("This case has reached its intake AI usage limit.", 402, "INTAKE_BUDGET_REACHED");
    }
    const previous = input ? thread : thread.filter(m => m.id !== after);
    const turn = await ClientQuestionsSvc.interpret(workspace, userId, c, previous, text, !input);
    const messageId = input ? randomUUID() : last!.id;
    const { edits, reply } = turn;
    const place = await ClientQuestionsSvc.applyTurn(workspace, userId, c, plan, text, messageId, turn);
    const saved = await CaseQuestionsRepo.saveConversation(caseId, workspace.id, userId, { after, messageId, text: input ? text : undefined,
      reply, suggestions: turn.suggestions, previous: row, plan: edits.length ? plan : undefined, place });
    if (saved) {
      await IntakeChatSvc.forgetSession(caseId).catch(() => logger.warn("Client intake: could not clear interview context", { caseId }));
      await ClientIntakeSvc.scheduleAuto(caseId, userId, "questions");
    }
    const latest = await readConversation(caseId);
    if (!saved && input && !alreadySaved(latest.messages, input.after, text)) throw new HttpError("Your conversation has changed. Please try again.", 409, "QUESTION_NOT_CURRENT");
    return currentFactRows(workspace, caseId, latest.state, latest.plan);
  }

  /** Interpret an incoming source message against the same evidence and corrected file on every intake surface. */
  private static async interpret(workspace: ClientWorkspace, userId: string, c: ClientCaseRow, earlier: Awaited<ReturnType<typeof IntakeChatRepo.listByCase>>, text: string, opening: boolean, savedDetails?: Map<QuestionDetail, string>, savedMessageId?: string) {
    const caseId = c.id;
    const [intake, evidence] = await Promise.all([
      ClientIntakeSvc.get(workspace, caseId),
      chatDocumentContext(caseId, c.documents.filter(doc => doc.ragStatus === "READY")),
    ]);
    const account = conversationLines(earlier);
    const messages = earlier.map(m => ({ role: m.role, text: m.content }));
    const basics = intake.basics ?? caseBasics(c, intake, workspace.tenantCode);
    const remainingStatus = intake.completeness?.criteria.find(b => b.key === "status" && !b.met)?.label;
    const placeQuestion = workspace.tenantCode === "UK" ? "Which part of the UK did this happen in?" : workspace.tenantCode === "KR" ? "Which city or province in Korea did this happen in?" : "Which Philippine town or city did this happen in?";
    // The opening story is already saved, but its background extraction can still be pending.
    // Empty fields at this point cannot tell the interviewer what the client omitted.
    const draft = JSON.stringify({ site: workspace.tenantCode, placeQuestion, remainingStatus: opening ? undefined : remainingStatus,
      confirmedBasics: basics.filter(b => b.met).map(b => b.label), outstandingBasics: opening ? undefined : basics.filter(b => !b.met).map(b => b.label),
      geography: opening && workspace.tenantCode === "UK" ? ukTownGeography(text) : undefined,
      caseFile: intakeFacts(intake), location: c.jurisdiction, region: c.ukJurisdiction,
      documents: c.documents.map((doc) => ({ name: doc.name, status: doc.ragStatus })) });
    const language = languageOf(`${messages.find((m) => m.role === "user")?.text ?? ""}\n${text}`, workspace.tenantCode);
    const prompt = conversationPrompt(account, draft, text, workspace.tenantCode, opening) + `\nWrite the client-facing reply in ${LANGUAGE_NAME[language]}.` + (savedDetails
      ? `\nThis message is already saved. The following are the prior accepted field values: ${JSON.stringify(Object.fromEntries(savedDetails))}. Record any explicit revision to those values even if the background draft already quotes the new message. Other facts are read separately. The reply is internal and will not be sent.` : "");
    const ownWords = messages.filter((m) => m.role === "user").map((m) => m.text);
    const knownPeople = [...intake.people.map((p) => p.name), ...ownWords].join("\n");
    // The speaker's own introduction rules out their existing opposing role even if
    // the model's narrative review fails. It alone cannot distinguish a client from a
    // helper. Accept a more specific role only from a sourced proposed classification.
    const speaker = opening ? undefined : intake.formFields.opponents?.find(p => introducesSelf(text, p.name));
    const selfEdit: FactEdit | undefined = speaker ? { detail: "otherSide", value: "", evidence: text,
      people: [{ name: speaker.name, kind: "unknown" }] } : undefined;
    function includeSpeaker(edits: FactEdit[]) {
      if (!speaker || !selfEdit) return edits;
      const group = edits.find(edit => edit.detail === "otherSide");
      const role = group?.people?.find(p => p.name.toLowerCase() === speaker.name.toLowerCase());
      if (role && role.kind !== "opponent") return edits;
      if (group) group.people = [...(group.people ?? []), ...selfEdit.people!];
      else edits.push({ ...selfEdit });
      return edits;
    }
    const generate = async (instruction: string) => {
      const raw = await callChatWonderRest([instruction, evidence].filter(Boolean).join("\n\n"), await getChatWonderSessionId(), undefined, workspace.tenantCode,
        { audience: "clients", usage: { feature: "clientQuestionsCheck", userId, caseId } });
      return String(raw.response ?? raw.intermediate_response ?? "");
    };
    const rejected = (stage: string) => {
      logger.info("Intake conversation proposal rejected", { caseId, site: workspace.tenantCode, stage });
      return null;
    };
    let firstProse: InterpretedAnswer | undefined;
    const readProposal = (raw: string) => {
      // Preserve the original spoken answer even if the field edits are malformed. It may only
      // be shown after an independent prose-only review against the unchanged case file.
      if (!firstProse && !savedDetails) firstProse = parseTurn(raw, text, language, draft, knownPeople, true, true) ?? undefined;
      const proposal = parseTurn(raw, text, language, `${ownWords.join("\n")}\n${draft}`, knownPeople, true, opening);
      if (!proposal?.reply) return rejected("format-or-evidence");
      if (savedDetails) proposal.edits = proposal.edits.filter(edit => edit.detail !== "fact" && savedDetails.has(edit.detail));
      const offered = proposal.edits.length;
      proposal.edits = proposal.edits.filter(edit => {
        if (edit.detail === "place") {
          const valid = proposal.town
            ? parseIncidentTown([{ text: proposal.town, sources: ["M1"] }], [{ id: "turn", role: "user", text, at: new Date() }])
            : workspace.tenantCode === "UK" && ukPlaceChipOf(edit.evidence ?? text);
          if (!valid) { rejected("unsupported-place"); return false; }
        }
        const misclassified = edit.people?.some(p => p.kind === "opponent" &&
          (intake.people.some(known => known.kind === "client" && known.name.toLowerCase() === p.name.toLowerCase()) ||
            [...ownWords, text].some(words => introducesSelf(words, p.name))));
        if (misclassified) { rejected("speaker-as-opponent"); return false; }
        return true;
      });
      if (offered && !proposal.edits.length && !selfEdit) return null;
      proposal.edits = includeSpeaker(proposal.edits).map(edit => resolveCaseEdit(edit, intake, savedMessageId));
      return proposal;
    };
    let result: InterpretedAnswer | null = null;
    let feedback = "";
    let amended: string | undefined;
    for (let attempt = 0; attempt < 3 && (attempt < 2 || amended); attempt++) {
      result = readProposal(amended ?? await generate(prompt + (attempt ? `\nRevise your response. ${feedback || "Each participant correction needs its evidence and people array inside the same edit. Recheck the exact words and roles."}` : "")));
      amended = undefined;
      if (!result?.reply) continue;
      const preview = applyFactEdits(structuredClone(intake), [{ id: "conversation", messageId: "new", question: "", why: "", answer: text, skipped: false, edits: result.edits }]);
      const review = savedDetails
        ? `[intake file] Verify these proposed changes to previously accepted case fields against the client's latest words. Check role, amount, field, attribution and literal evidence. A proposal may omit unrelated fields. Return {"accepted":true} if the edits preserve what is still true and apply each explicit change to the prior accepted values. Otherwise return {"accepted":false,"reason":"all errors","corrected":{"reply":${JSON.stringify(language === "ko" ? "확인했습니다." : language === "tl" ? "Nasuri na." : "Reviewed")},"edits":[...]}} with every supported correction. This is an internal check of the edits only.\n${JSON.stringify({ prior: Object.fromEntries(savedDetails), account, draft, text, edits: result.edits })}`
        : reviewConversationPrompt(account, draft, text, result, intakeFacts(preview), opening);
      const verdict = parseConversationReview(await generate(review));
      if (verdict !== true) {
        rejected("independent-review");
        feedback = verdict.feedback;
        const corrected = verdict.corrected ? readProposal(verdict.corrected) : null;
        // The opening is prose only. A revised reply from the independent reader has
        // already been reviewed and cannot change the file.
        if (opening && corrected) { result = corrected; break; }
        amended = corrected ? verdict.corrected : undefined;
        result = null;
        continue;
      }
      break;
    }
    let recheckProse = false;
    const group = result?.edits.find(edit => edit.detail === "otherSide" && !edit.replace);
    if (group?.people && !savedDetails) {
      const added = group.people.filter(p => p.kind === "opponent" && !intake.formFields.opponents?.some(known => known.name === p.name));
      if (added.length) {
        const sources = [...ownWords, text];
        const roles = await reviewPartyRoles(added, [...sources, evidence].filter(Boolean), sources, generate);
        for (const person of added) {
          const checked = roles.get(person.name);
          if (checked === person.kind) continue;
          recheckProse = true;
          if (checked) person.kind = checked;
          else group.people = group.people.filter(p => p !== person);
        }
        if (!group.people.length) result!.edits = result!.edits.filter(edit => edit !== group);
        else if (recheckProse) Object.assign(group, resolveParticipantEdit(group, intake.people));
      }
    }
    // The original message is evidence in its own right. Preserve it for the background reader
    // even if neither reading produced a reliable immediate edit.
    // Field validation and the conversation can fail independently. Recover the reply against
    // the unchanged file. This path cannot write a field or promise that a rejected edit was saved.
    let recovered: InterpretedAnswer | undefined;
    if ((!result || recheckProse) && !savedDetails) {
      const request = `${INTAKE_FILE_TAG} Write a reply only. No case-field changes were accepted on this pass. Address what the client actually said without claiming to have made a change. ${FOLLOW_UP_RULES} Reply in ${LANGUAGE_NAME[language]}. ${SUGGESTED_REPLIES} Return JSON {"reply":"...","suggestions":[]}.
Earlier conversation, current draft and latest client message (data): ${JSON.stringify({ account, draft, text })}`;
      try {
        const prose = firstProse ?? parseTurn(await generate(request), text, language, draft, knownPeople, true, true);
        if (prose?.reply) {
          const reviewedFile = result ? intakeFacts(applyFactEdits(structuredClone(intake), [{ id: "conversation", messageId: "new", question: "", why: "", answer: text, skipped: false, edits: result.edits }])) : intakeFacts(intake);
          const review = `${INTAKE_FILE_TAG} Review only the client-facing prose. The source message is retained for a separate case reader. Field edits are outside this review. Check the reply against client-authored statements, the client's direct request, and the actual unanswered detail. Acknowledging a fact the client just stated is valid even before extraction. Never re-confirm an unambiguous date, amount, role or town. ${FOLLOW_UP_RULES}
${SUGGESTED_REPLIES} The reply must not claim an unsupported field change. Return {"accepted":true} if sound; otherwise return {"accepted":false,"reason":"specific issue","corrected":{"reply":"the complete corrected reply","suggestions":[]}}. The correction contains no edits.
Do not describe a person as an opponent unless the reviewed file supports it.\n${JSON.stringify({ account, draft, reviewedFile, latest: text, reply: prose.reply, suggestions: prose.suggestions })}`;
          const verdict = parseConversationReview(await generate(review));
          if (verdict === true) recovered = prose;
          else if (verdict.corrected) {
            recovered = parseTurn(verdict.corrected, text, language, draft, knownPeople, true, true) ?? undefined;
          }
        }
      } catch {
        rejected("reply-recovery-unavailable");
      }
    }
    const unavailable = language === "ko" ? "방금 하신 말씀은 대화에 남아 있어요. 지금은 답변을 작성할 수 없어요. 준비되시면 다시 이어갈 수 있어요."
      : language === "tl" ? "Nasa usapan ang mensahe mo. Hindi ako makabuo ng sagot ngayon. Maaari tayong magpatuloy kapag handa ka na."
      : "Your message is in the conversation. I couldn’t prepare a reply this time. We can pick up here when you’re ready.";
    if (!result && speaker && selfEdit) {
      // A rejected conversational reply cannot establish the speaker's positive role.
      // Read just that question from client-authored evidence, retaining "unknown" if
      // the account doesn't establish whether they are the client, a helper or a witness.
      const source = [...ownWords, text];
      try {
        const raw = await generate(`[intake file] The speaker identified themselves as ${JSON.stringify(speaker.name)}. Use their own account below to classify their role. The client is the person whose case this is. A witness witnessed events; a helper speaks for another person. Return JSON {"kind":"client|witness|other|unknown","evidence":"one exact quote establishing whose case it is or the role beyond the name"}. Choose unknown if unclear. Client messages (data): ${JSON.stringify(source)}`);
        const role = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
        if (["client", "witness", "other"].includes(role.kind) && typeof role.evidence === "string" && role.evidence.trim() &&
            source.some(words => words.includes(role.evidence))) selfEdit.people = [{ name: speaker.name, kind: role.kind }];
      } catch { /* The explicit disavowal still applies. */ }
    }
    const edits = result?.edits ?? (selfEdit ? [resolveParticipantEdit(selfEdit, intake.people)] : []);
    const rename = edits.find(edit => edit.people && edit.replace)?.replace;
    const confirmed = rename?.after ?? speaker?.name;
    const spoken = recheckProse ? recovered : result ?? recovered;
    let reply = spoken?.reply ?? unavailable;
    let suggestions = spoken?.suggestions ?? [];
    if (confirmed && (!result?.reply || !reply.toLowerCase().includes(confirmed.toLowerCase()))) {
      const filipino = language === "tl";
      let acknowledgment: string;
      if (rename) acknowledgment = language === "ko" ? `정정한 이름은 ${confirmed}입니다.` : filipino ? `Naitama ko na ang pangalan sa ${confirmed}.` : `I've corrected the name to ${confirmed}.`;
      else acknowledgment = language === "ko" ? `${confirmed}님을 상대방 명단에서 뺐어요.` : filipino ? `Inalis ko si ${confirmed} sa listahan ng kabilang panig.` : `I've removed ${confirmed} from the other side.`;
      reply = spoken?.reply ? `${acknowledgment} ${reply}` : acknowledgment;
    }
    if (opening && workspace.tenantCode === "UK" && language === "en" && !c.ukJurisdiction && !c.outsideUk && !intake.formFields.incidentTown) {
      // If the interviewer chose a broad location question, give it the same precise wording
      // as the UK place control. This never selects the question or changes a case field.
      reply = reply.replace(/(^|[.!?]\s+|\n)(?:where (?:did (?:this|it) (?:happen|take place)|did you work)|(?:which|what) (?:town or city|city or town)(?: in the UK)? (?:was this (?:in|about)|did (?:this happen|you work)(?: in)?))\?$/iu,
        (_match, boundary: string) => boundary + ukPlaceQuestion().question);
    }
    if (workspace.tenantCode === "UK" && language === "en" &&
        /which part of the UK did this happen in(?:\?|: England and Wales, Scotland,? or Northern Ireland\?)$/iu.test(reply)) {
      suggestions = ukPlaceQuestion().chips;
    }
    return { edits, result, reply, suggestions };
  }

  private static async applyTurn(workspace: ClientWorkspace, userId: string, c: ClientCaseRow, plan: QuestionPlan, text: string, messageId: string,
    { edits, result }: { edits: FactEdit[]; result: InterpretedAnswer | null }) {
    const caseId = c.id;
    let place;
    for (const edit of edits) {
      if (edit.detail === "place") {
        const uk = workspace.tenantCode === "UK";
        const region = uk ? ukPlaceChipOf(result?.town ?? edit.evidence ?? text) ?? result?.ukJurisdiction : null;
        const priorTownFits = !uk || !region || c.ukJurisdiction === region;
        const changes = { where: result?.town ?? (priorTownFits ? c.jurisdiction : "") ?? "", ...(uk && { ukJurisdiction: region ?? null, outsideUk: false }) };
        await CaseAccess.assertCanEdit(caseId, userId);
        const prepared = await ClientCaseSvc.prepareChanges(workspace, caseId, changes);
        place = { jurisdiction: prepared.jurisdiction, ukJurisdiction: prepared.ukJurisdiction, outsideUk: prepared.outsideUk };
        edit.value = [changes.where, region].filter(Boolean).join(", ");
      }
    }
    if (edits.length) {
      recordConversationEdits(plan, workspace, text, messageId, edits);
    }
    return place;
  }

  /** A Story edit or a completed Interview turn already has its own transcript entry.
   * If the file has accepted edits, interpret the later message before reapplying them.
   * Use the same review as Questions without appending another reply. */
  static async reviewSavedMessages(caseId: string, userId: string, through: string, savedPlan: QuestionPlan): Promise<boolean> {
    const firstEdit = savedPlan.turns?.find(turn => turn.messageId && turn.edits?.length)?.messageId;
    if (!firstEdit || firstEdit === through || savedPlan.reviewedMessageId === through) return false;
    const thread = await IntakeChatRepo.listByCase(caseId);
    const positions = new Map(thread.map((message, index) => [message.id, index]));
    const last = positions.get(through) ?? -1;
    const first = Math.max(positions.get(firstEdit) ?? -1, positions.get(savedPlan.reviewedMessageId ?? "") ?? -1);
    if (first < 0 || last <= first) return false;
    const paired = new Set(thread.filter(m => m.role === "assistant").map(m => m.parentMessageId));
    const pending = thread.slice(first + 1, last + 1).filter(m => m.role === "user" &&
      (m.replyStatus === "DONE" || (m.replyStatus == null && !paired.has(m.id))));
    if (!pending.length) return false;
    // Conversation turns have already completed filing and fact review, including a decision to save no edits.
    const reviewed = new Set((await prisma.clientConversationTurn.findMany({ where: { id: { in: pending.map(m => m.id) } },
      select: { id: true } })).map(t => t.id));
    const workspace = await ClientCaseSvc.workspaceFor(userId, "");
    let changed = false;
    for (const message of pending) {
      if (reviewed.has(message.id)) continue;
      const row = await CaseQuestionsRepo.find(caseId);
      if (!row?.plan || row.plan.reviewedMessageId === message.id || row.plan.turns?.some(t => t.messageId === message.id)) continue;
      const c = await ClientCaseSvc.load(workspace, caseId);
      const position = positions.get(message.id)!;
      const earlier = thread.slice(0, position);
      const savedDetails = new Map<QuestionDetail, string>();
      for (const t of row.plan.turns ?? []) {
        if ((positions.get(t.messageId ?? "") ?? -1) < position) {
          for (const edit of t.edits ?? []) if (edit.detail !== "fact") savedDetails.set(edit.detail, edit.value);
        }
      }
      const turn = await ClientQuestionsSvc.interpret(workspace, userId, c, earlier, message.content, false, savedDetails, message.id);
      if (!turn.result && !turn.edits.length) break;
      // A newer accepted edit on the same subject wins even if its background job
      // runs first. Unrelated edits from this message still belong in the file.
      const later = row.plan.turns?.findIndex(t => t.messageId && (positions.get(t.messageId) ?? Infinity) > position) ?? -1;
      if (later >= 0) {
        const newer = row.plan.turns!.slice(later).flatMap(t => t.edits ?? []);
        turn.edits = turn.edits.filter(edit => !newer.some(next => next.detail === edit.detail ||
          next.people?.some(p => edit.people?.some(q => q.name.toLowerCase() === p.name.toLowerCase()))));
      }
      const place = await ClientQuestionsSvc.applyTurn(workspace, userId, c, row.plan, message.content, message.id, turn);
      if (later >= 0 && turn.edits.length) row.plan.turns!.splice(later, 0, row.plan.turns!.pop()!);
      row.plan.reviewedMessageId = message.id;
      if (!await CaseQuestionsRepo.saveReviewed(caseId, workspace.id, row.updatedAt, row.plan, place)) break;
      changed = true;
    }
    return changed;
  }

  /** Starts the questions, or picks them up where the client left off. */
  static async start(workspace: ClientWorkspace, userId: string, caseId: string): Promise<QuestionsState> {
    assertClientIntakeOpen(workspace.tenantCode);
    const caseRow = await ClientCaseSvc.load(workspace, caseId);

    const existing = await CaseQuestionsRepo.find(caseId);
    if (existing && existing.status !== "PLANNING") {
      resume(existing, workspace.tenantCode, caseRow);
      const plan = existing.plan;
      if (!plan || !plan.questions.some((q) => q.status === "OPEN")) return stateOf(existing);
      const place = plan.questions.find((q) => q.detail === "place" && q.status === "OPEN");
      const known = hasPlace(caseRow, workspace.tenantCode);
      const intake = await ClientIntakeSvc.get(workspace, caseId);
      if (intake.status === "RUNNING" && place && !known) throw new HttpError("We're still reading your story.", 409, "INTAKE_RUNNING");
      const reviewed = await ClientQuestionsSvc.reviewUpdatedAccount(workspace, userId, caseId, existing, intake);
      const cached = intake.generatedAt && plan.storyPlaceCheckVersion === 2 && plan.storyPlaceCheckedAt === intake.generatedAt && plan.knownTown === (caseRow.jurisdiction ?? undefined);
      if (place && (known || !cached)) {
        const checked = await ClientQuestionsSvc.fillStoryPlace(workspace, userId, caseRow, intake);
        if (hasPlace(caseRow, workspace.tenantCode)) {
          plan.turns ??= legacyHistory(plan.questions);
          plan.questions = plan.questions.filter((q) => q !== place);
        } else if (workspace.tenantCode === "UK") useKnownPlace(plan, place, caseRow);
        if (!reviewed && !checked && !known && !caseRow.jurisdiction && !caseRow.ukJurisdiction) return stateOf(existing);
        if (checked && intake.generatedAt) Object.assign(plan, { storyPlaceCheckedAt: intake.generatedAt, storyPlaceCheckVersion: 2 });
      } else if (!reviewed) return stateOf(existing);
      const status = plan.questions.some((q) => q.status === "OPEN") ? "OPEN" : "DONE";
      const change = { status, total: plan.questions.length, plan } as const;
      if (!await CaseQuestionsRepo.revise(caseId, existing.updatedAt, change)) throw planningChanged();
      return stateOf(change);
    }
    if (existing) {
      if (Date.now() - existing.updatedAt.getTime() < PLANNING_STALE_MS) {
        throw new HttpError("Your questions are being prepared. Try again in a moment.", 409, "QUESTIONS_PREPARING");
      }
      await CaseQuestionsRepo.release(caseId);
    }

    // The questions follow the story's reading: until it's done, the missing details aren't known.
    const intake = await ClientIntakeSvc.get(workspace, caseId);
    if (intake.status === "RUNNING") {
      throw new HttpError("We're still reading your story. Try again in a moment.", 409, "INTAKE_RUNNING");
    }

    if (!(await CaseQuestionsRepo.claim(caseId))) {
      // Another start got there first: show its list, or ask to wait while it's written.
      const raced = await CaseQuestionsRepo.find(caseId);
      if (raced && raced.status !== "PLANNING") return stateOf(resume(raced, workspace.tenantCode, caseRow));
      throw new HttpError("Your questions are being prepared. Try again in a moment.", 409, "QUESTIONS_PREPARING");
    }

    try {
      const checked = await ClientQuestionsSvc.fillStoryPlace(workspace, userId, caseRow, intake);
      const details = openDetails({
        tenantCode: workspace.tenantCode,
        place: { ukJurisdiction: caseRow.ukJurisdiction, outsideUk: caseRow.outsideUk, where: caseRow.jurisdiction },
        missing: intake.formFields.missing,
        knownOpponent: !!intake.formFields.opponents?.length,
        knownStatus: !!intake.formFields.currentStatus?.length,
        knownGoal: !!intake.formFields.clientGoals?.some((goal) => goal.sources.some(isClientAccount)),
        unmetReadiness: intake.completeness ? intake.completeness.criteria.filter((c) => !c.met).map((c) => c.key) : null,
      });
      const plan = await ClientQuestionsSvc.write(workspace, userId, caseRow, details, intake);
      if (intake.generatedAt) plan.accountCheckedAt = intake.generatedAt;
      const place = plan.questions.find((q) => q.detail === "place");
      if (checked && intake.generatedAt) Object.assign(plan, { storyPlaceCheckedAt: intake.generatedAt, storyPlaceCheckVersion: 2 });
      if (workspace.tenantCode === "UK" && place) useKnownPlace(plan, place, caseRow);
      const total = plan.questions.length;
      await CaseQuestionsRepo.save(caseId, { status: total ? "OPEN" : "DONE", total, plan });
      logger.info("Client questions: list written", { caseId, details: plan.questions.map((q) => q.detail), dropped: plan.dropped.map((d) => d.detail) });
      return stateOf({ status: total ? "OPEN" : "DONE", total, plan });
    } catch (err) {
      await CaseQuestionsRepo.release(caseId).catch((releaseErr) => logger.error("Client questions: couldn't release a failed list", { err: releaseErr, caseId }));
      throw err;
    }
  }

  /** A newer story reading can answer questions on an already-open list, including a partial follow-up. */
  private static async reviewUpdatedAccount(workspace: ClientWorkspace, userId: string, caseId: string, row: CaseQuestionsRow, intake: CaseIntake): Promise<boolean> {
    const plan = row.plan!;
    if (intake.status !== "READY" || !intake.generatedAt || intake.generatedAt === plan.accountCheckedAt) return false;
    const pending = plan.questions.filter((q) => q.status === "OPEN" && q.detail !== "place");
    if (!pending.length) return false;
    const thread = await IntakeChatRepo.listByCase(caseId);
    const messages = thread.filter((m) => m.role === "user" && m.content.trim());
    if (!messages.length) return false;
    const input = `The client updated their account. Which pending questions are fully answered by their own words? Use their most recent account, including corrections. For each completed question copy its id and a verbatim quote from one client message, and give value: the answer written as ${CASE_FACT_WORDING}. Leave partial, ambiguous or superseded answers out. The assistant's questions provide context only. Return only {"covered":[{"id":"...","quote":"...","value":"..."}]} or {"covered":[]}.\nPending questions: ${JSON.stringify(pending.map(currentOf))}\nConversation oldest first:\n${conversationLines(thread)}`;
    try {
      const reply = await callChatWonderRest(input, await getChatWonderSessionId(), undefined, workspace.tenantCode,
        { audience: "clients", usage: { feature: "clientQuestionsCheck", userId, caseId } });
      const raw = String(reply.response ?? reply.intermediate_response ?? "");
      const { covered } = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
      if (!Array.isArray(covered)) return false;
      plan.turns ??= legacyHistory(plan.questions);
      for (const entry of covered) {
        const q = pending.find((q) => currentOf(q).id === entry?.id && q.status === "OPEN");
        if (!q || typeof entry.quote !== "string" || !entry.quote.trim() || entry.quote.length > 1500) continue;
        const source = messages.find((m) => m.content.includes(entry.quote));
        if (!source) continue;
        if (q.followUp?.status === "OPEN") Object.assign(q.followUp, { status: "ANSWERED", answer: entry.quote });
        else q.answer = entry.quote;
        q.status = "ANSWERED";
        const worded = ["otherSide", "witnesses", "place"].includes(q.detail) ? undefined : rewordingOf(entry.value, entry.quote);
        const value = worded ?? (q.detail === "terms" ? resolveCaseEdit({ detail: "terms", value: entry.quote }, intake, source.id).value : entry.quote);
        q.storyAnswer = { messageId: source.id, value };
      }
      plan.accountCheckedAt = intake.generatedAt;
      return true;
    } catch {
      logger.warn("Client questions: could not review pending questions against the updated account", { caseId });
      return false;
    }
  }

  private static async fillStoryPlace(workspace: ClientWorkspace, userId: string, row: ClientCaseRow, intake: CaseIntake | null): Promise<boolean> {
    const uk = workspace.tenantCode === "UK";
    if (hasPlace(row, workspace.tenantCode) || !intake) return true;
    let incident = intake.formFields.incidentTown;
    if (intake.generatedAt && (!incident || (uk && incident.ukJurisdiction === undefined) || intake.status === "STALE")) {
      const reread = await ClientIntakeSvc.readStoryTown(workspace, userId, row.id);
      if (reread === undefined) return false;
      incident = reread;
    }
    if (!incident?.sources.some((s) => s.kind === "CLIENT" && s.messageId)) return !!intake.generatedAt && incident !== undefined;
    const citedIds = new Set(incident.sources.filter(s => s.kind === "CLIENT").map(s => s.messageId));
    const accounts = await IntakeChatRepo.listByCase(row.id);
    const sourceAt = accounts.filter(m => m.role === "user" && citedIds.has(m.id)).at(-1)?.createdAt;
    if (row.clientLocationUpdatedAt && !sourceAt) return true;
    const stored = await ClientIntakeSvc.storeStoryPlace(workspace, userId, row, incident, undefined, sourceAt);
    if (stored === "changed") throw planningChanged();
    // An older reading also lacks classified participants. Refresh it through the usual
    // budgeted intake job after the location change has made its fingerprint stale.
    if (stored === "saved" && intake.formFields.opponents === undefined) await ClientIntakeSvc.scheduleAuto(row.id, userId, "case-details");
    return true;
  }

  /** Where a case's questions are, without starting them: null when there's no list yet (or it's
   * still being written). For the case page's "questions left" banner; never calls the AI. */
  static async read(workspace: ClientWorkspace, caseId: string, conversation = false): Promise<QuestionsState | null> {
    const c = await ClientCaseSvc.load(workspace, caseId);
    if (conversation) {
      const { messages, state, plan } = await readConversation(caseId);
      return messages.length ? currentFactRows(workspace, caseId, state, plan) : null;
    }
    const row = await CaseQuestionsRepo.find(caseId);
    if (!row || row.status === "PLANNING") return null;
    const state = stateOf(resume(row, workspace.tenantCode, c));
    return row.plan ? currentFactRows(workspace, caseId, state, row.plan) : state;
  }

  static async answer(workspace: ClientWorkspace, userId: string, caseId: string, input: { questionId: string; text: string; via: AnswerVia }): Promise<QuestionsState> {
    const { row, question, onFollowUp } = await ClientQuestionsSvc.onQuestion(workspace, caseId, input.questionId);
    const plan = row.plan!;
    const text = maskResidentNumbers(input.text.trim(), workspace.tenantCode);
    const asked = currentOf(question);
    const previous = plan.turns?.at(-1);
    if (previous?.id === asked.id && previous.question === asked.question && previous.value === null && previous.answer === text) return stateOf(row);
    const clarifying = previous?.clarification && previous.id === asked.id;
    const chip = clarifying ? undefined : asked.chips.find((candidate) => candidate.toLowerCase() === text.toLowerCase());
    const result: InterpretedAnswer = chip ? { answer: chip, edits: [] } :
      await ClientQuestionsSvc.checkAnswer(workspace, userId, caseId, plan, asked, text);
    const uk = workspace.tenantCode === "UK";
    const locationReply = question.detail === "place" && result.answer || result.edits.find((e) => e.detail === "place")?.value;
    if (!chip && locationReply && !result.town) {
      const region = uk && ukPlaceChipOf(locationReply);
      if (uk && region) result.town = singleUkTown(result.answer ?? text);
      if (!result.town && (!region || !locationReply.toLowerCase().includes(region.toLowerCase()))) {
        const reading = await ClientIntakeSvc.readStoryTown(workspace, userId, caseId, { question: asked.question, text });
        if (reading) {
          result.town = reading.text;
          if (uk && reading.ukJurisdiction) result.ukJurisdiction = reading.ukJurisdiction;
        }
      }
    }
    const place: Pick<ClientCaseChanges, "ukJurisdiction" | "outsideUk" | "where"> = {};
    // The case file shows the answer as a fact; the client's own words stay in the chat and in answer.
    let value = question.detail === "place" || question.detail === "otherSide" || question.detail === "witnesses" || chip
      ? result.answer : result.value ?? result.answer;
    let follow = value && !onFollowUp ? (chip ? plannedFollowUp(question, chip, workspace.tenantCode).followUp : result.followUp) : undefined;
    if (value && question.detail === "place") {
      if (onFollowUp || workspace.tenantCode !== "UK") {
        value = chip ?? result.town ?? null;
        if (value) place.where = value.slice(0, CLIENT_CASE_WHERE_MAX_LENGTH);
      } else {
        const proposed = plan.proposedTown;
        const confirmed = proposed && /^yes$/i.test(value);
        const town = confirmed ? proposed : result.town ?? singleUkTown(value) ?? plan.knownTown;
        const region = confirmed ? ukPlaceChipOf(proposed) : result.ukJurisdiction ?? ukPlaceChipOf(value) ?? (result.town && ukPlaceChipOf(result.town));
        if (region) {
          place.ukJurisdiction = region;
          if (town) place.where = town;
          value = town && place.where ? `${town}, ${region}` : region;
          follow = place.where ? undefined : ukPlaceQuestion().followUps[region];
          delete plan.proposedTown;
          delete plan.knownTown;
        } else if (result.town && !plan.knownTown) {
          place.where = result.town;
          useKnownTown(plan, question, result.town);
          value = null;
          result.reply ??= plan.language === "ko" ? `${result.town} 지역으로 기록했어요.` : `I've recorded ${result.town}.`;
        } else {
          value = null;
          if (proposed && /^(?:no|somewhere else)$/i.test(result.answer!)) {
            Object.assign(question, ukPlaceQuestion());
            delete plan.proposedTown;
          }
        }
      }
      if (!value && !result.reply && asked.question === question.question) result.reply = plan.language === "ko" ? "어디에서 일어났는지 알려 주세요." : "Where did this happen?";
    }
    for (const edit of result.edits) {
      if (edit.detail !== "place") continue;
      const region = result.ukJurisdiction ?? ukPlaceChipOf(edit.value);
      if (workspace.tenantCode === "UK" && region) {
        Object.assign(place, { ukJurisdiction: region, outsideUk: false, where: result.town ?? "" });
        edit.value = place.where ? `${place.where}, ${region}` : region;
        edit.answersQuestion = !!place.where;
        if (plan.proposedTown || plan.knownTown) {
          const proposedQuestion = plan.questions.find((q) => q.detail === "place" && q.status === "OPEN");
          if (proposedQuestion) Object.assign(proposedQuestion, ukPlaceQuestion());
          delete plan.proposedTown;
          delete plan.knownTown;
        }
      } else if (result.town) {
        edit.value = place.where = result.town;
        edit.answersQuestion = !uk;
        if (uk) Object.assign(place, { ukJurisdiction: null, outsideUk: false });
      } else throw new HttpError("Please tell us the location you want to correct.", 422, "QUESTION_PLACE_UNCLEAR");
      if (uk && !edit.answersQuestion) {
        let pending = plan.questions.find((q) => q.detail === "place");
        if (!pending) {
          pending = ukPlaceQuestion();
          plan.questions.push(pending);
        }
        Object.assign(pending, ukPlaceQuestion(), { followUp: null });
        if (place.where) useKnownTown(plan, pending, place.where);
        else if (region) pending.followUp = { ...pending.followUps[region]!, status: "OPEN", answer: null };
      }
    }
    if (value) {
      if (onFollowUp) Object.assign(question.followUp!, { status: "ANSWERED", answer: value });
      else question.answer = value;
      if (follow) question.followUp = { ...follow, status: "OPEN", answer: null };
      else question.status = "ANSWERED";
    }
    revisePending(plan, result.edits, workspace);
    return ClientQuestionsSvc.record(workspace, userId, caseId, row,
      { id: asked.id, question: asked.question, why: asked.why, answer: text, skipped: false, value, ...(result.reply && { reply: result.reply }),
        ...(result.edits.length && { edits: result.edits }), ...(!value && !result.edits.length && !place.where && result.reply && { clarification: true }) }, text, place);
  }

  /** "I don't know, skip": the question is left for the lawyer to ask. A skipped follow-up leaves its
   * detail answered as far as it went. `text` is what the client is shown saying, in their language. */
  static async skip(workspace: ClientWorkspace, userId: string, caseId: string, input: { questionId: string; text?: string }): Promise<QuestionsState> {
    const { row, question, onFollowUp } = await ClientQuestionsSvc.onQuestion(workspace, caseId, input.questionId);
    const asked = currentOf(question);
    if (onFollowUp) {
      question.followUp = { ...question.followUp!, status: "SKIPPED", answer: null };
      question.status = "ANSWERED";
    } else {
      question.status = "SKIPPED";
      question.answer = null;
    }
    return ClientQuestionsSvc.record(workspace, userId, caseId, row,
      { id: asked.id, question: asked.question, why: asked.why, answer: null, value: null, skipped: true },
      maskResidentNumbers(input.text?.trim() || DEFAULT_SKIP_TEXT, workspace.tenantCode), {});
  }

  /** The case's list and the question the client is on, checked against the one they answered. */
  private static async onQuestion(workspace: ClientWorkspace, caseId: string, questionId: string) {
    assertClientIntakeOpen(workspace.tenantCode);
    const c = await ClientCaseSvc.load(workspace, caseId);
    const row = await CaseQuestionsRepo.find(caseId);
    if (!row || row.status === "PLANNING" || !row.plan) {
      throw new HttpError("Start the questions first.", 409, "QUESTIONS_NOT_STARTED");
    }
    resume(row, workspace.tenantCode, c);
    row.plan.turns ??= legacyHistory(row.plan.questions);
    row.plan.version = QUESTION_PLAN_VERSION;
    const question = row.plan.questions.find((q) => q.status === "OPEN");
    if (row.status === "DONE" || !question) throw new HttpError("These questions are already done.", 409, "QUESTIONS_DONE");
    const current = currentOf(question);
    // An answer from a screen that's behind (another tab, a double tap) never lands on the wrong question.
    if (current.id !== questionId) throw new HttpError("That question has already been answered.", 409, "QUESTION_NOT_CURRENT");
    if (await IntakeChatRepo.hasPendingTurn(caseId)) {
      throw new HttpError("An answer is still being written in your chat. Wait for it, then carry on.", 409, "TURN_IN_PROGRESS");
    }
    return { row, question, onFollowUp: current.followUp };
  }

  /** Saves the changed list (refused if another answer saved first), then keeps the question and the
   * client's words in the case's chat, puts a place answer on the case, and, after the last
   * question, reads the case again. */
  private static async record(
    workspace: ClientWorkspace,
    userId: string,
    caseId: string,
    row: CaseQuestionsRow,
    turn: QuestionTurn,
    said: string,
    changes: Pick<ClientCaseChanges, "ukJurisdiction" | "outsideUk" | "where">,
  ): Promise<QuestionsState> {
    const plan = row.plan!;
    const done = plan.questions.every((q) => q.status !== "OPEN");
    const status = done ? "DONE" : "OPEN";
    const messageId = randomUUID();
    plan.turns!.push({ ...turn, messageId });
    const refresh = done || !!turn.edits?.length;
    let place;
    if (Object.keys(changes).length) {
      await CaseAccess.assertCanEdit(caseId, userId);
      const { ukJurisdiction, outsideUk, jurisdiction } = await ClientCaseSvc.prepareChanges(workspace, caseId, changes);
      place = { ukJurisdiction, outsideUk, jurisdiction };
    }
    if (!(await CaseQuestionsRepo.saveIfUnchanged(caseId, row.updatedAt, { status, total: plan.questions.length, plan }, {
      organizationId: workspace.id, userId, asked: turn.question, said, reply: turn.reply, messageId, place, refresh,
    }))) {
      throw new HttpError("That question has already been answered.", 409, "QUESTION_NOT_CURRENT");
    }

    await IntakeChatSvc.forgetSession(caseId).catch((err) => logger.warn("Client questions: couldn't refresh chat session", { err, caseId }));
    if (refresh) await ClientIntakeSvc.scheduleAuto(caseId, userId, "questions").catch((err) => logger.warn("Client questions: couldn't schedule intake refresh", { err, caseId }));
    return stateOf({ status, total: plan.questions.length, plan });
  }

  private static async checkAnswer(
    workspace: ClientWorkspace,
    userId: string,
    caseId: string,
    plan: QuestionPlan,
    question: QuestionView,
    answer: string,
  ): Promise<InterpretedAnswer> {
    const language = plan.language ?? "en";
    const [messages, intake] = await Promise.all([IntakeChatRepo.listByCase(caseId), ClientIntakeSvc.get(workspace, caseId)]);
    const fields = intake.formFields;
    const context = [conversationLines(messages), JSON.stringify({
      people: intake.people.map(({ name, role, kind }) => ({ name, role, kind })),
      venue: fields.venue, incidentTown: fields.incidentTown?.text,
      terms: fields.roleAndTerms?.map((i) => i.text), reason: fields.reasonGiven?.map((i) => i.text),
      relationship: fields.relationship?.map((i) => i.text), goals: fields.clientGoals?.map((i) => i.text),
      status: fields.currentStatus?.map((i) => i.text),
      site: workspace.tenantCode,
      pendingQuestions: plan.questions.filter((q) => q.status === "OPEN").map((q) => ({ detail: q.detail, question: currentOf(q).question })),
      corrected: stateOf({ status: "OPEN", total: plan.questions.length, plan }).correctedDetails,
    })].join("\n");
    try {
      const prompt = answerPrompt(question.question, answer, language, context);
      const knownPeople = [...intake.people.map((p) => p.name), ...messages.filter((m) => m.role === "user").map((m) => m.content)].join("\n");
      for (let attempt = 0; attempt < 2; attempt++) {
        const instructions = attempt === 0 ? prompt : `${prompt}\nRead the client message again. Include answersQuestion for each edited pending detail and quote its supporting evidence if complete.`;
        const reply = await callChatWonderRest(instructions, await getChatWonderSessionId(), undefined, workspace.tenantCode,
          { audience: "clients", usage: { feature: "clientQuestionsCheck", userId, caseId } });
        const result = parseTurn(String(reply.response ?? reply.intermediate_response ?? ""), answer, language, context, knownPeople);
        if (!result || (question.detail === "otherSide" && result.answer && introducesSelf(answer, result.answer)) ||
            result.edits.some((e) => e.answersQuestion === undefined && plan.questions.some((q) => q.detail === e.detail && q.status === "OPEN"))) continue;
        result.edits = result.edits.map(edit => resolveCaseEdit(edit, intake));
        return result;
      }
    } catch {
      logger.warn("Client questions: answer check unavailable", { caseId, detail: question.detail });
    }
    throw new HttpError("We couldn't read your answer just now. Please try again.", 503, "QUESTION_ANSWER_UNCLEAR");
  }

  /** The list for `details`: the AI's questions, with the UK's own place question first, capped. */
  private static async write(
    workspace: ClientWorkspace,
    userId: string,
    caseRow: Awaited<ReturnType<typeof ClientCaseSvc.load>>,
    details: QuestionDetail[],
    intake: CaseIntake,
  ): Promise<QuestionPlan> {
    const ukPlace = workspace.tenantCode === "UK" && details.includes("place");
    const forAi = details.filter((d) => !(ukPlace && d === "place"));

    let written: Omit<QuestionPlan, "version"> = { questions: [], dropped: [] };
    // The questions' language is the story's, decided here rather than left to the AI.
    let language: PlanLanguage = "en";
    if (forAi.length) {
      const messages = await IntakeChatRepo.listByCase(caseRow.id);
      language = languageOf(messages.find((m) => m.role === "user")?.content ?? "", workspace.tenantCode);
      const prompt = buildQuestionsPrompt({
        tenantCode: workspace.tenantCode,
        details: forAi,
        caseDetails: caseDetailsBlock(
          {
            title: caseRow.caseName,
            caseAreas: intake.formFields.typeOfAction,
            ukJurisdiction: caseRow.ukJurisdiction,
            outsideUk: caseRow.outsideUk,
            where: caseRow.jurisdiction,
            side: caseRow.clientSide,
            notes: caseRow.notes,
          },
          caseRow.parties.map((p) => ({ name: p.name, designation: p.designation })),
          workspace.tenantCode === "UK",
        ),
        conversation: [conversationLines(messages), `Known case facts (use the client's latest correction): ${JSON.stringify({
          opponents: intake.formFields.opponents?.map((p) => p.name),
          witnesses: intake.formFields.witnesses?.map((p) => p.name),
          relationship: intake.formFields.relationship?.map((i) => i.text),
          terms: intake.formFields.roleAndTerms?.map((i) => i.text),
          reasonGiven: intake.formFields.reasonGiven?.map((i) => i.text),
          status: intake.formFields.currentStatus?.map((i) => i.text),
          goals: intake.formFields.clientGoals?.map((i) => i.text),
        })}`].join("\n"),
        today: siteDay(new Date(), workspace.tenantCode),
        language,
      });
      let parsed: Omit<QuestionPlan, "version"> | null = null;
      try {
        const reply = await callChatWonderRest(prompt, await getChatWonderSessionId(), undefined, workspace.tenantCode, {
          audience: "clients", usage: { feature: "clientQuestions", userId, caseId: caseRow.id },
        });
        parsed = parseQuestionsReply(String(reply.response ?? reply.intermediate_response ?? ""), { details: forAi, tenantCode: workspace.tenantCode, language });
      } catch (err) {
        logger.warn("Client questions: writing the list failed", { err, caseId: caseRow.id });
      }
      if (!parsed) throw new HttpError("We couldn't prepare your questions just now.", 502, "QUESTIONS_FAILED");
      written = parsed;
    }

    // Outside the UK the AI decides whether the town still needs asking and suggests the places to
    // tap, but the question itself is the app's: always the same plain words, in the story's language.
    const aiQuestions = written.questions.map((q) => (q.detail === "place" ? { ...q, ...townQuestion(language, q.chips, workspace.tenantCode), followUps: {} } : q));
    const questions = capQuestions([...(ukPlace ? [ukPlaceQuestion()] : []), ...aiQuestions]);
    return { version: QUESTION_PLAN_VERSION, questions, dropped: written.dropped, language };
  }
}
