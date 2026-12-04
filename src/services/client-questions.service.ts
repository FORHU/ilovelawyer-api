import ClientCaseSvc, { type ClientCaseChanges, type ClientWorkspace } from "./client-case.service";
import CaseAccess from "../utils/case-access";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import ClientIntakeSvc from "./client-intake.service";
import CaseQuestionsRepo, { type CaseQuestionsRow } from "../repositories/case-questions.repository";
import ClientCaseRepo, { type ClientCaseRow } from "../repositories/client-case.repository";
import type { CaseIntake } from "../types/client-intake";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { assertClientAiOpen } from "../constants/client-sites.constants";
import { caseDetailsBlock } from "../utils/client-intake-extract";
import { randomUUID } from "crypto";
import { answerPrompt, parseTurn, type FactEdit, type QuestionTurn, type InterpretedAnswer } from "../utils/client-question-turn";
import {
  QUESTION_PLAN_VERSION,
  buildQuestionsPrompt,
  capQuestions,
  conversationLines,
  followUpId,
  openDetails,
  parseQuestionsReply,
  languageOf,
  plannedFollowUp,
  townQuestion,
  ukPlaceQuestion,
  ukPlaceChipOf,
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
  for (const turn of history) {
    const detail = turn.id.split(".")[0] as QuestionDetail;
    if (turn.value && detail in correctedDetails) correctedDetails[detail] = turn.value;
    for (const edit of turn.edits ?? []) correctedDetails[edit.detail] = edit.value;
  }
  return {
    status: row.status === "DONE" || !next ? "DONE" : "OPEN",
    total: row.total,
    answered: questions.filter((q) => q.status === "ANSWERED").length,
    skipped: questions.filter((q) => q.status === "SKIPPED").length,
    current,
    history: history.map(({ edits, ...turn }) => turn),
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
    for (const q of plan.questions.filter((q) => q.status === "OPEN")) {
      if (edit.replace) {
        const { before, after } = edit.replace;
        q.followUps = Object.fromEntries(Object.entries(q.followUps).map(([chip, prompt]) => [chip.split(before).join(after), prompt]));
      }
      const prompts: QuestionPrompt[] = [q, ...Object.values(q.followUps)];
      if (q.followUp?.status === "OPEN") prompts.push(q.followUp);
      for (const p of prompts) {
        if (edit.replace) {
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

/** A day as the client sees it, UK time (as client-intake.service.ts's ukDay). */
function ukDay(at: Date): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/London", year: "numeric", month: "2-digit", day: "2-digit" }).format(at);
}

function planningChanged(): HttpError {
  return new HttpError("The case changed while its questions were being prepared. Try again.", 409, "QUESTIONS_PREPARING");
}

function useKnownTown(plan: QuestionPlan, place: PlannedQuestion, town: string) {
  delete plan.proposedTown;
  plan.knownTown = town;
  Object.assign(place, ukPlaceQuestion(), { question: `Which part of the UK is ${town} in?` });
}

/**
 * The Questions step after a client's story (the new-client flow, step 3): the details the case still
 * needs, asked one at a time. The list is written once. Free-text replies can answer the current
 * question, correct the client's account, or request clarification.
 *
 * No chat credit is spent: the call counts toward the case's AI usage like the intake reading.
 */
export default class ClientQuestionsSvc {
  /** Starts the questions, or picks them up where the client left off. */
  static async start(workspace: ClientWorkspace, userId: string, caseId: string): Promise<QuestionsState> {
    assertClientAiOpen(workspace.tenantCode);
    const caseRow = await ClientCaseSvc.load(workspace, caseId);

    const existing = await CaseQuestionsRepo.find(caseId);
    if (existing && existing.status !== "PLANNING") {
      resume(existing, workspace.tenantCode, caseRow);
      const plan = existing.plan;
      const place = plan?.questions.find((q) => q.detail === "place" && q.status === "OPEN");
      if (workspace.tenantCode !== "UK" || !place || !plan) return stateOf(existing);
      const known = caseRow.outsideUk || !!(caseRow.jurisdiction && caseRow.ukJurisdiction);
      const intake = known ? null : await ClientIntakeSvc.get(workspace, caseId);
      if (intake?.status === "RUNNING") throw new HttpError("We're still reading your story.", 409, "INTAKE_RUNNING");
      if (intake?.generatedAt && plan.storyPlaceCheckedAt === intake.generatedAt && plan.knownTown === (caseRow.jurisdiction ?? undefined)) return stateOf(existing);
      const checked = await ClientQuestionsSvc.fillStoryPlace(workspace, userId, caseRow, intake);
      if (caseRow.outsideUk || (caseRow.jurisdiction && caseRow.ukJurisdiction)) {
        plan.turns ??= legacyHistory(plan.questions);
        plan.questions = plan.questions.filter((q) => q !== place);
      } else if (caseRow.jurisdiction && !caseRow.ukJurisdiction) {
        useKnownTown(plan, place, caseRow.jurisdiction);
      }
      if (!checked && !known && !caseRow.jurisdiction) return stateOf(existing);
      if (checked && intake?.generatedAt) plan.storyPlaceCheckedAt = intake.generatedAt;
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
      const checked = workspace.tenantCode === "UK" && await ClientQuestionsSvc.fillStoryPlace(workspace, userId, caseRow, intake);
      const details = openDetails({
        tenantCode: workspace.tenantCode,
        place: { ukJurisdiction: caseRow.ukJurisdiction, outsideUk: caseRow.outsideUk, where: caseRow.jurisdiction },
        missing: intake.formFields.missing,
        unmetReadiness: intake.completeness ? intake.completeness.criteria.filter((c) => !c.met).map((c) => c.key) : null,
      });
      const plan = await ClientQuestionsSvc.write(workspace, userId, caseRow, details, intake.formFields.typeOfAction);
      const place = plan.questions.find((q) => q.detail === "place");
      if (checked && intake.generatedAt) plan.storyPlaceCheckedAt = intake.generatedAt;
      if (workspace.tenantCode === "UK" && place && caseRow.jurisdiction && !caseRow.ukJurisdiction) {
        useKnownTown(plan, place, caseRow.jurisdiction);
      }
      const total = plan.questions.length;
      await CaseQuestionsRepo.save(caseId, { status: total ? "OPEN" : "DONE", total, plan });
      logger.info("Client questions: list written", { caseId, details: plan.questions.map((q) => q.detail), dropped: plan.dropped.map((d) => d.detail) });
      return stateOf({ status: total ? "OPEN" : "DONE", total, plan });
    } catch (err) {
      await CaseQuestionsRepo.release(caseId).catch((releaseErr) => logger.error("Client questions: couldn't release a failed list", { err: releaseErr, caseId }));
      throw err;
    }
  }

  private static async fillStoryPlace(workspace: ClientWorkspace, userId: string, row: ClientCaseRow, intake: CaseIntake | null): Promise<boolean> {
    if (row.outsideUk || (row.ukJurisdiction && row.jurisdiction) || !intake) return true;
    let incident = intake.formFields.incidentTown;
    if (intake.generatedAt && (incident === undefined || (incident && incident.ukJurisdiction === undefined) || intake.status === "STALE")) {
      const reread = await ClientIntakeSvc.readStoryTown(workspace, userId, row.id);
      if (reread === undefined) return false;
      incident = reread;
    }
    if (!incident?.sources.some((s) => s.kind === "CLIENT" && s.messageId)) return !!intake.generatedAt && incident !== undefined;
    const town = incident.text;
    if (row.jurisdiction && row.jurisdiction.toLowerCase() !== town.toLowerCase()) return true;
    const region = incident.ukJurisdiction ?? null;
    if (region && row.ukJurisdiction && row.ukJurisdiction !== region) return true;
    const ukJurisdiction = row.ukJurisdiction || region;
    if (row.jurisdiction && row.ukJurisdiction === ukJurisdiction) return true;
    await CaseAccess.assertCanEdit(row.id, userId);
    await ClientCaseSvc.prepareChanges(workspace, row.id, { where: town, ...(ukJurisdiction && { ukJurisdiction }) });
    if (!await ClientCaseRepo.fillStoryPlace(row, workspace.id, town, ukJurisdiction)) throw planningChanged();
    row.jurisdiction = town;
    row.ukJurisdiction = ukJurisdiction;
    // An older reading also lacks classified participants. Refresh it through the usual
    // budgeted intake job after the location change has made its fingerprint stale.
    if (intake.formFields.opponents === undefined) await ClientIntakeSvc.scheduleAuto(row.id, userId, "case-details");
    return true;
  }

  /** Where a case's questions are, without starting them: null when there's no list yet (or it's
   * still being written). For the case page's "questions left" banner; never calls the AI. */
  static async read(workspace: ClientWorkspace, caseId: string): Promise<QuestionsState | null> {
    const c = await ClientCaseSvc.load(workspace, caseId);
    const row = await CaseQuestionsRepo.find(caseId);
    return row && row.status !== "PLANNING" ? stateOf(resume(row, workspace.tenantCode, c)) : null;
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
    const place: Pick<ClientCaseChanges, "ukJurisdiction" | "outsideUk" | "where"> = {};
    let value = result.answer;
    let follow = value && !onFollowUp ? plannedFollowUp(question, value, workspace.tenantCode).followUp ?? result.followUp : undefined;
    if (value && question.detail === "place") {
      if (onFollowUp || workspace.tenantCode !== "UK") {
        value = chip ?? result.town ?? null;
        if (value) place.where = value.slice(0, CLIENT_CASE_WHERE_MAX_LENGTH);
      } else {
        const proposed = plan.proposedTown;
        const confirmed = proposed && /^yes$/i.test(value);
        const town = confirmed ? proposed : result.town ?? plan.knownTown;
        const region = ukPlaceChipOf(confirmed ? proposed : value);
        if (region) {
          if (region === "Outside the UK") Object.assign(place, { ukJurisdiction: null, outsideUk: true, where: "" });
          else {
            place.ukJurisdiction = region;
            if (town) place.where = town;
          }
          value = town && place.where ? `${town}, ${region}` : region;
          follow = place.where ? undefined : ukPlaceQuestion().followUps[region];
          delete plan.proposedTown;
          delete plan.knownTown;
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
      const region = ukPlaceChipOf(edit.value);
      if (workspace.tenantCode === "UK" && region) {
        Object.assign(place, { ukJurisdiction: region === "Outside the UK" ? null : region, outsideUk: region === "Outside the UK", where: region === "Outside the UK" ? "" : result.town ?? "" });
        edit.value = place.where ? `${place.where}, ${region}` : region;
        if (plan.proposedTown || plan.knownTown) {
          const proposedQuestion = plan.questions.find((q) => q.detail === "place" && q.status === "OPEN");
          if (proposedQuestion) Object.assign(proposedQuestion, ukPlaceQuestion());
          delete plan.proposedTown;
          delete plan.knownTown;
        }
      } else if (result.town && workspace.tenantCode !== "UK") edit.value = place.where = result.town;
      else throw new HttpError("Please tell us the location you want to correct.", 422, "QUESTION_PLACE_UNCLEAR");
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
        ...(result.edits.length && { edits: result.edits }), ...(!value && !result.edits.length && result.reply && { clarification: true }) }, text, place);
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
    assertClientAiOpen(workspace.tenantCode);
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
    if (!(await CaseQuestionsRepo.saveIfUnchanged(caseId, row.updatedAt, { status, plan }, {
      organizationId: workspace.id, userId, asked: turn.question, said, reply: turn.reply, messageId, place, refresh,
    }))) {
      throw new HttpError("That question has already been answered.", 409, "QUESTION_NOT_CURRENT");
    }

    await IntakeChatSvc.forgetSession(caseId).catch((err) => logger.warn("Client questions: couldn't refresh chat session", { err, caseId }));
    if (refresh) await ClientIntakeSvc.scheduleAuto(caseId, userId, "questions").catch((err) => logger.warn("Client questions: couldn't schedule intake refresh", { err, caseId }));
    return stateOf({ status, total: row.total, plan });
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
      questions: plan.questions.map((q) => q.question),
      corrected: stateOf({ status: "OPEN", total: plan.questions.length, plan }).correctedDetails,
    })].join("\n");
    try {
      const reply = await callChatWonderRest(
        answerPrompt(question.question, answer, language, context),
        await getChatWonderSessionId(),
        undefined,
        workspace.tenantCode,
        { audience: "clients", usage: { feature: "clientQuestionsCheck", userId, caseId } },
      );
      const knownPeople = [...intake.people.map((p) => p.name), ...messages.filter((m) => m.role === "user").map((m) => m.content)].join("\n");
      const result = parseTurn(String(reply.response ?? reply.intermediate_response ?? ""), answer, language, context, knownPeople);
      if (result) {
        for (const edit of result.edits) {
          if (!edit.people) continue;
          const wanted = edit.detail === "otherSide" ? "opponent" : "witness";
          const known = wanted === "opponent" ? fields.opponents : fields.witnesses;
          const names = new Map((known ?? []).map((p) => [p.name.toLowerCase(), p.name]));
          for (const p of edit.people) {
            if (p.kind === wanted) names.set(p.name.toLowerCase(), p.name);
            else names.delete(p.name.toLowerCase());
          }
          edit.value = [...names.values()].join(", ");
        }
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
    caseAreaNames: string[],
  ): Promise<QuestionPlan> {
    const ukPlace = workspace.tenantCode === "UK" && details.includes("place");
    const forAi = details.filter((d) => !(ukPlace && d === "place"));

    let written: Omit<QuestionPlan, "version"> = { questions: [], dropped: [] };
    // The questions' language is the story's, decided here rather than left to the AI.
    let language: PlanLanguage = "en";
    if (forAi.length) {
      const messages = await IntakeChatRepo.listByCase(caseRow.id);
      language = languageOf(messages.find((m) => m.role === "user")?.content ?? "");
      const prompt = buildQuestionsPrompt({
        tenantCode: workspace.tenantCode,
        details: forAi,
        caseDetails: caseDetailsBlock(
          {
            title: caseRow.caseName,
            caseAreas: caseAreaNames,
            ukJurisdiction: caseRow.ukJurisdiction,
            outsideUk: caseRow.outsideUk,
            where: caseRow.jurisdiction,
            side: caseRow.clientSide,
            notes: caseRow.notes,
          },
          caseRow.parties.map((p) => ({ name: p.name, designation: p.designation })),
          workspace.tenantCode === "UK",
        ),
        conversation: conversationLines(messages),
        today: ukDay(new Date()),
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
    const aiQuestions = written.questions.map((q) => (q.detail === "place" ? { ...q, ...townQuestion(language, q.chips), followUps: {} } : q));
    const questions = capQuestions([...(ukPlace ? [ukPlaceQuestion()] : []), ...aiQuestions]);
    return { version: QUESTION_PLAN_VERSION, questions, dropped: written.dropped, language };
  }
}
