import { visibleIntakeReplies } from "../utils/intake-reply-choices";
import { createHash, randomUUID } from "crypto";
import prisma from "../lib/prisma";
import { CLIENT_INTAKE_AI_BUDGET_USD } from "../config";
import { assertClientIntakeOpen, clientAiUnlimited } from "../constants/client-sites.constants";
import CaseQuestionsRepo from "../repositories/case-questions.repository";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import LlmUsageRepo from "../repositories/llm-usage.repository";
import HttpError from "../utils/http-error";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientIntakeSvc from "./client-intake.service";
import { openConversation, sendConversationTurn } from "./client-conversation.service";
import ClientQuestionsSvc, { stateOf, type AnswerVia } from "./client-questions.service";

const stale = () => new HttpError("Your conversation has changed. Reopen it and try again.", 409, "QUESTION_NOT_CURRENT");

function requestId(caseId: string, operation: string, cursor: string | null, text: string) {
  const hex = createHash("sha256").update(JSON.stringify([caseId, operation, cursor, text])).digest("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), "5" + hex.slice(13, 16), "8" + hex.slice(17, 20), hex.slice(20, 32)].join("-");
}

async function checkWrite(workspace: ClientWorkspace, caseId: string) {
  if (await IntakeChatRepo.hasPendingTurn(caseId)) throw new HttpError("A reply is being written.", 409, "TURN_IN_PROGRESS");
  if (!clientAiUnlimited(workspace.tenantCode) && await LlmUsageRepo.sumCostUsd(caseId) >= CLIENT_INTAKE_AI_BUDGET_USD) {
    throw new HttpError("This case has reached its intake AI usage limit.", 402, "INTAKE_BUDGET_REACHED");
  }
}

type Result = Awaited<ReturnType<typeof sendConversationTurn>>;
type Input = { after: string | null; text: string };

export default class LegacyConversationSvc {
  static async questions(workspace: ClientWorkspace, userId: string, caseId: string, result?: Result) {
    assertClientIntakeOpen(workspace.tenantCode);
    const row = await ClientCaseSvc.load(workspace, caseId);
    if (row.userId !== userId) throw new HttpError("Case not found", 404);
    const [old, messages] = await Promise.all([
      ClientQuestionsSvc.read(workspace, caseId),
      result?.messages ?? IntakeChatRepo.listByCase(caseId).then(rows => rows.filter(m => m.role !== "system" && (m.content || m.documentIds.length))
        .map(m => ({ id: m.id, role: m.role, text: m.content, suggestions: visibleIntakeReplies(m.suggestions) }))),
    ]);
    return { total: 0, answered: 0, skipped: 0, history: [], ...old, status: "DONE" as const, current: null,
      messages, accountMessages: result?.accountMessages ?? [], ...(result && { conversationId: result.id }) };
  }

  static async start(workspace: ClientWorkspace, userId: string, caseId: string) {
    const state = await LegacyConversationSvc.questions(workspace, userId, caseId);
    const [only] = state.messages;
    if (state.messages.length !== 1 || only.role !== "user" || !only.text) return state;
    const source = await IntakeChatRepo.findReplyState(only.id);
    if (!source || source.userId !== userId || source.replyStatus !== null) return state;
    try { await checkWrite(workspace, caseId); }
    catch (e) { if (e instanceof HttpError && e.code === "INTAKE_BUDGET_REACHED") return state; throw e; }
    const scope = { workspace, userId };
    const thread = await openConversation(scope, randomUUID(), caseId);
    const result = await sendConversationTurn(scope, thread.id, { id: only.id, text: only.text }, caseId,
      { expectedRevision: thread.revision, openingSourceId: only.id });
    return LegacyConversationSvc.questions(workspace, userId, caseId, result);
  }

  static async converse(workspace: ClientWorkspace, userId: string, caseId: string, input: Input) {
    assertClientIntakeOpen(workspace.tenantCode);
    const scope = { workspace, userId };
    const thread = await openConversation(scope, randomUUID(), caseId);
    const text = maskResidentNumbers(input.text.trim(), workspace.tenantCode);
    const id = requestId(caseId, "conversation", input.after, text);
    const prior = await prisma.clientConversationTurn.findUnique({ where: { id }, select: { conversationId: true } });
    const messages = thread.messages.filter(m => m.text || m.documentIds.length);
    if (!prior && (messages.at(-1)?.id ?? null) !== input.after) {
      const position = input.after == null ? -1 : messages.findIndex(m => m.id === input.after);
      const old = messages[position + 1];
      if ((input.after == null || position >= 0) && old?.role === "user" && old.text === text && messages[position + 2]?.role === "assistant") {
        return LegacyConversationSvc.questions(workspace, userId, caseId);
      }
      throw stale();
    }
    if (!prior) await checkWrite(workspace, caseId);
    const result = await sendConversationTurn(scope, thread.id, { id, text }, caseId, { expectedRevision: thread.revision });
    return LegacyConversationSvc.questions(workspace, userId, caseId, result);
  }

  static async answer(workspace: ClientWorkspace, userId: string, caseId: string, input: { questionId: string; text: string; via: AnswerVia }) {
    assertClientIntakeOpen(workspace.tenantCode);
    const scope = { workspace, userId };
    const thread = await openConversation(scope, randomUUID(), caseId);
    const id = requestId(caseId, "answer", input.questionId, input.text);
    const saved = await prisma.clientConversationTurn.findUnique({ where: { id }, select: { conversationId: true } });
    const old = await CaseQuestionsRepo.find(caseId);
    const question = old && stateOf(old).current;
    if (!saved && input.questionId !== "conversation" && question?.id !== input.questionId) {
      if (old && stateOf(old).history.some(t => t.id === input.questionId && t.answer === input.text)) {
        return LegacyConversationSvc.questions(workspace, userId, caseId);
      }
      throw stale();
    }
    if (!saved) await checkWrite(workspace, caseId);
    const result = await sendConversationTurn(scope, thread.id, { id, text: input.text }, caseId, { expectedRevision: thread.revision,
      ...(old && question?.id === input.questionId && { question: { id: question.id, text: question.question }, questionVersion: old.updatedAt }) });
    return LegacyConversationSvc.questions(workspace, userId, caseId, result);
  }

  static async skip(workspace: ClientWorkspace, userId: string, caseId: string, input: { questionId: string; text?: string }) {
    const state = await LegacyConversationSvc.questions(workspace, userId, caseId);
    const old = await CaseQuestionsRepo.find(caseId);
    const question = old && stateOf(old).current;
    if (state.history.some(t => t.id === input.questionId && t.skipped)) return state;
    if (!old?.plan || !question || question.id !== input.questionId) throw stale();
    const q = old.plan.questions.find(q => q.detail === question.detail)!;
    if (question.followUp && q.followUp) {
      q.followUp.status = "SKIPPED";
      q.status = "ANSWERED";
    } else q.status = "SKIPPED";
    old.plan.turns ??= [...state.history];
    old.plan.turns.push({ id: question.id, question: question.question, why: question.why, answer: null, skipped: true });
    const status = old.plan.questions.some(q => q.status === "OPEN") ? "OPEN" : "DONE";
    if (!await CaseQuestionsRepo.revise(caseId, old.updatedAt, { status, plan: old.plan, total: old.total })) throw stale();
    return LegacyConversationSvc.questions(workspace, userId, caseId);
  }

  static async story(workspace: ClientWorkspace, userId: string, text: string, caseId?: string, key?: string) {
    assertClientIntakeOpen(workspace.tenantCode);
    const scope = { workspace, userId };
    if (caseId) { await ClientCaseSvc.load(workspace, caseId); await checkWrite(workspace, caseId); }
    const threadId = key ? requestId(userId, "story-thread", caseId ?? null, key) : randomUUID();
    const thread = await openConversation(scope, threadId, caseId);
    const messageId = key ? requestId(thread.id, "story", key, "") : randomUUID();
    const next = await sendConversationTurn(scope, thread.id, { id: messageId, text }, caseId);
    const target = next.caseId;
    const current = next.messages.filter(m => m.id === messageId || "replyToId" in m && m.replyToId === messageId);
    return { case: target ? await ClientCaseSvc.get(workspace, target) : null, messageId,
      intake: target ? await ClientIntakeSvc.get(workspace, target) : null,
      conversationId: thread.id, accountMessages: caseId ? next.accountMessages : current };
  }
}
