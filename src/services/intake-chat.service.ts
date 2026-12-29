import { visibleIntakeReplies } from "../utils/intake-reply-choices";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import { openConversation, recordedNotes, sendConversationTurn, unfiledCaseMessages, type TurnStep } from "./client-conversation.service";
import { randomUUID } from "crypto";
import prisma from "../lib/prisma";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import IntakeChatGenerationQueue, { IntakeChatGenerationJob } from "../queues/intake-chat-generation.queue";
import { redis } from "../lib/redis";
import { emitToUser } from "../lib/socket";
import { runInLlmUsageScope } from "../lib/llm-usage-scope";
import ConsentSvc from "./consent.service";
import { CLIENT_STORY_MAX_LENGTH } from "../constants/client-case.constants";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { deleteFromS3, getProxyFileUrl, uploadToS3 } from "../utils/s3";
import SecurityAuditSvc from "./security-audit.service";
import { transcribeS3Media } from "./transcription.service";
import { synthesizeSpeechToBuffer } from "../utils/polly";
import { toSpeechPlainText } from "../utils/tts-text";
import { narrowingScope, type MessageScope } from "../utils/message-scope";

/** How a running intake turn is stopped — same shape as ChatSvc's GenerationControl, its own
 * copy (see intake-field-crypto.ts's doc comment on why duplication here is deliberate). */
interface IntakeGenerationControl {
  abort: AbortController;
}

const CANCEL_POLL_INTERVAL_MS = 1_000;

/** How much of the earlier chat is handed to a new Chat Wonder session (see earlierConversationBlock). */
const EARLIER_CONVERSATION_MAX_MESSAGES = 30;
const EARLIER_CONVERSATION_MAX_CHARS_PER_MESSAGE = 1_500;

/** The chat before the turn `currentMessageId`, oldest first, for a new Chat Wonder session that
 * never saw it. Intake relies on the session to remember the conversation (only the case details,
 * readiness and document excerpts are sent each turn), so without this the client's earlier
 * answers would be lost and the AI would start the interview over. Empty when there's no history. */
export function earlierConversationBlock(rows: { id: string; role: string; content: string }[], currentMessageId: string): string {
  const end = rows.findIndex((m) => m.id === currentMessageId);
  // The client's first message is where they told what happened (a whole story, on the story-first
  // way in): repeated in full, where later messages are cut.
  const firstId = rows.find((m) => m.role === "user" && m.content.trim())?.id;
  const history = (end < 0 ? rows : rows.slice(0, end))
    .filter((m) => (m.role === "user" || m.role === "assistant") && m.content.trim());
  const before = history.slice(-EARLIER_CONVERSATION_MAX_MESSAGES);
  const first = history.find((m) => m.id === firstId);
  if (first && !before.includes(first)) before[0] = first;
  if (!before.length) return "";
  const lines = before.map(
    (m) => `${m.role === "user" ? "Client" : "You"}: ${m.content.trim().slice(0, m.id === firstId ? CLIENT_STORY_MAX_LENGTH : EARLIER_CONVERSATION_MAX_CHARS_PER_MESSAGE)}`,
  );
  return `Earlier conversation with this client (the chat session was restarted, so it is repeated here). Carry on from it: don't greet the client again or ask what they've already answered.\n${lines.join("\n")}`;
}

function intakeSessionKey(caseId: string): string {
  // A distinct key prefix from chatWonderSessionKey's "chatwonder:session:<consultationId>" —
  // the intake pipeline's own session cache namespace, never colliding with the lawyer/client one.
  return `chatwonder:session:intake:${caseId}`;
}

/** Asynchronous transport for older Interview clients, with the same reviewed conversation writer as the current API. */
export default class IntakeChatSvc {
  private static activeGenerations = new Map<string, IntakeGenerationControl>();

  /** The chat, oldest first. `replying` mirrors ClientCaseSvc.listMessages' existing shape so the
   * frontend's polling/typing-indicator logic needs no change once repointed. `accountMessages`,
   * only when asked for, is what was said here but not added to the case (#908). */
  static async listMessages(workspace: ClientWorkspace, userId: string, caseId: string, includeAccount = false) {
    const messages = await IntakeChatRepo.listByCase(caseId, prisma, true);
    const visible = messages.filter((m) => m.role === "user" || m.role === "assistant");
    // A turn with no reply has only its recorded note, which isn't in the case: it follows the client's message (#926).
    const unanswered = await prisma.clientConversationTurn.findMany({ where: { filedCaseId: caseId, replyUnavailable: true } });
    const notes = new Map(recordedNotes(unanswered, caseId, new Set(visible.map(m => m.id))).map(n => [n.replyToId, n]));
    return {
      replying: visible.some((m) => m.role === "user" && m.replyStatus === "PENDING"),
      messages: visible.flatMap((m) => {
        const note = m.role === "user" ? notes.get(m.id) : undefined;
        return note ? [shown(m), { id: note.id, role: "ai" as const, text: note.text, replyStatus: null, documentIds: [],
          suggestions: [], audioUrl: null, createdAt: note.createdAt, replyUnavailable: true }] : [shown(m)];
      }),
      ...(includeAccount && { accountMessages: await unfiledCaseMessages({ workspace, userId }, caseId) }),
    };
    function shown(m: (typeof visible)[number]) {
      // audioKey (the client's own recording) on a user turn, replyAudioKey (the Polly
      // synthesis) on its assistant reply — never both on the same row. Inline disposition: it's
      // played in the chat, never offered as a download.
      const audioKey = m.role === "user" ? m.audioKey : m.replyAudioKey;
      return {
        id: m.id,
        role: m.role === "user" ? ("user" as const) : ("ai" as const),
        text: m.content,
        replyStatus: m.role === "user" ? m.replyStatus : null,
        // Document names/status aren't resolved inline here (IntakeMessage carries only ids, no
        // relation like Message.documents) — the frontend already has a document-list endpoint
        // for a case; resolve names there rather than duplicating that join on every message read.
        documentIds: m.role === "user" ? m.documentIds : [],
        // #158: tappable reply suggestions for THIS question — never on the user's own turn.
        suggestions: m.role === "assistant" ? visibleIntakeReplies(m.suggestions) : [],
        audioUrl: audioKey ? getProxyFileUrl(audioKey, { disposition: "inline" }) : null,
        createdAt: m.createdAt,
        replyUnavailable: false,
      };
    }
  }

  /** Queue the original account input. The case holds a neutral reservation until filing review commits. */
  static async enqueueIntakeGeneration(
    workspace: ClientWorkspace,
    userId: string,
    caseId: string,
    text: string,
    documentIds?: string[],
    audioKey?: string,
    scope?: MessageScope,
  ): Promise<{ messageId: string; sessionId: string; replyStatus: "PENDING" }> {
    const sessionId = randomUUID();
    const about = narrowingScope(scope);
    text = maskResidentNumbers(text, workspace.tenantCode);
    const userMessage = await IntakeChatRepo.createUserMessageIfNoPendingTurn(caseId, "", userId);
    if (!userMessage) {
      throw new HttpError("A reply is already generating for this case", 409);
    }

    const job: IntakeChatGenerationJob = {
      jobId: userMessage.id,
      tenantCode: workspace.tenantCode,
      userId,
      caseId,
      sessionId,
      userInput: text,
      documentIds,
      audioS3Key: audioKey,
      ...(about && { scope: about }),
    };
    IntakeChatGenerationQueue.enqueue(job);
    return { messageId: userMessage.id, sessionId, replyStatus: "PENDING" };
  }

  /** Invalidate a cached session created by an older Interview worker. */
  static async forgetSession(caseId: string): Promise<void> {
    await redis.del(intakeSessionKey(caseId));
  }

  /** Stops an in-flight intake turn — same idiom as ChatSvc.cancelChatGeneration. */
  static async cancelIntakeGeneration(
    workspace: ClientWorkspace,
    requesterUserId: string,
    caseId: string,
    messageId: string,
  ): Promise<{ messageId: string; replyStatus: string | null; assistantMessageId?: string }> {
    const message = await IntakeChatRepo.findReplyState(messageId);
    if (!message) {
      const done = await prisma.clientConversationTurn.findFirst({ where: { id: messageId, conversation: {
        caseId, organizationId: workspace.id, userId: requesterUserId } }, select: { replyId: true } });
      if (done) return { messageId, replyStatus: "DONE", assistantMessageId: done.replyId };
    }
    if (!message || message.caseId !== caseId || message.role !== "user") {
      throw new HttpError("Message not found", 404);
    }

    // Ends the turn once — a second Stop, or a Stop that lost to the worker's own DONE/FAILED,
    // gets false here and changes nothing.
    const cancelled = await IntakeChatRepo.endPendingTurn(messageId, caseId, "CANCELLED");
    if (!cancelled) {
      const current = await IntakeChatRepo.findReplyState(messageId);
      if (!current) return IntakeChatSvc.cancelIntakeGeneration(workspace, requesterUserId, caseId, messageId);
      return { messageId, replyStatus: current.replyStatus };
    }

    IntakeChatSvc.activeGenerations.get(messageId)?.abort.abort();

    for (const uid of new Set([message.userId, requesterUserId].filter((id): id is string => Boolean(id)))) {
      try {
        emitToUser(uid, "chat:cancelled", { caseId, messageId });
      } catch (err) {
        logger.warn("Intake chat generation: emitToUser(chat:cancelled) failed", { err, messageId });
      }
    }
    return { messageId, replyStatus: "CANCELLED" };
  }

  /** Deletes a message from the case's chat — a user turn together with the answer to it, or just
   * an answer. Refused (409) while any answer in the case is still being written (Stop it first):
   * the running job holds the old session, which still remembers what's being deleted. The case's Chat Wonder session is
   * dropped so the AI forgets what was deleted: the next turn starts a new session and is handed
   * the chat as it now stands. The deleted turn's recordings are removed from S3 as well. */
  static async deleteMessage(workspace: ClientWorkspace, caseId: string, messageId: string): Promise<void> {
    const message = await IntakeChatRepo.findInCase(messageId, caseId);
    if (!message || message.role === "system") throw new HttpError("Message not found", 404);

    const audioKeys = await IntakeChatRepo.deleteTurn(messageId, caseId);
    if (audioKeys === "BUSY") {
      throw new HttpError("An answer is still being written. Stop it first, then delete.", 409, "TURN_IN_PROGRESS");
    }
    await redis.del(intakeSessionKey(caseId));
    for (const key of audioKeys) {
      await deleteFromS3(key).catch((err) => logger.warn("Intake chat: couldn't remove a deleted message's audio", { err, caseId, key }));
    }
    await SecurityAuditSvc.record({
      action: "case.item_deleted",
      organizationId: workspace.id,
      targetType: "case_item",
      targetId: messageId,
      caseId,
      payload: { route: "/client/cases/:caseId/messages/:messageId", role: message.role },
    });
  }

  static async processIntakeGenerationJob(job: IntakeChatGenerationJob): Promise<void> {
    if (!(await ConsentSvc.mayRunAi(job.userId))) {
      if (!await IntakeChatRepo.endPendingTurn(job.jobId, job.caseId, "FAILED")) return;
      logger.info("Intake chat generation: skipped, AI processing consent is withdrawn", { jobId: job.jobId, caseId: job.caseId });
      try {
        emitToUser(job.userId, "chat:error", { caseId: job.caseId, messageId: job.jobId, message: "The AI can't read your case until you agree to it in your account settings.",
          ...(!job.audioS3Key && job.userInput && { text: job.userInput }) });
      } catch (err) {
        logger.warn("Intake chat generation: emitToUser failed, continuing without it", { err, jobId: job.jobId });
      }
      return;
    }

    const control: IntakeGenerationControl = { abort: new AbortController() };
    IntakeChatSvc.activeGenerations.set(job.jobId, control);
    const cancelPoll = setInterval(() => {
      IntakeChatRepo.findReplyState(job.jobId)
        .then((state) => {
          if (state?.replyStatus === "CANCELLED") control.abort.abort();
        })
        .catch(() => {});
    }, CANCEL_POLL_INTERVAL_MS);

    try {
      await runInLlmUsageScope({ userId: job.userId, caseId: job.caseId }, () => IntakeChatSvc.runIntakeGenerationJob(job, control));
    } finally {
      clearInterval(cancelPoll);
      IntakeChatSvc.activeGenerations.delete(job.jobId);
    }
  }

  private static async runIntakeGenerationJob(job: IntakeChatGenerationJob, control: IntakeGenerationControl): Promise<void> {
    const { caseId, userId, jobId: messageId } = job;
    const initial = await IntakeChatRepo.findReplyState(messageId);
    if (initial?.replyStatus !== "PENDING" || initial.caseId !== caseId || initial.userId !== userId) return;
    function emit(event: string, payload: Record<string, unknown> = {}) {
      try { emitToUser(userId, event, { caseId, messageId, ...payload }); }
      catch (err) { logger.warn("Intake chat event delivery failed", { err, event, messageId }); }
    }
    emit("chat:started");
    // A recording's userInput is only a stand-in until it is transcribed.
    let text = job.audioS3Key ? "" : job.userInput;
    let step: TurnStep | "transcribe" = "transcribe";
    try {
      if (job.audioS3Key) {
        if (!job.audioS3Key.startsWith("voice-messages/" + caseId + "/") || job.audioS3Key.includes("..")) {
          throw new Error("Recording does not belong to this case");
        }
        text = (await transcribeS3Media(job.audioS3Key, "voice-msg-" + messageId, { speakerLabels: false })).trim();
        if (!text) throw new Error("Empty transcription");
      }
      if (control.abort.signal.aborted) return;
      step = "read";
      const workspace = await ClientCaseSvc.workspaceFor(userId, "");
      text = maskResidentNumbers(text, workspace.tenantCode);
      const scope = { workspace, userId };
      const thread = await openConversation(scope, randomUUID(), caseId);
      const send = () => {
        step = "read";
        return sendConversationTurn(scope, thread.id, { id: messageId, text, documentIds: job.documentIds, ...(job.scope && { scope: job.scope }) }, caseId,
          { reservation: { caseId, audioKey: job.audioS3Key }, onStep: next => { step = next; } });
      };
      const result = await send().catch(async err => {
        // Something else saved to the case while the reply was written, so nothing of this turn was
        // kept (#908). Answer once more from the case as it now is, unless the client stopped it.
        if (!(err instanceof HttpError) || err.code !== "CONVERSATION_CHANGED") throw err;
        if ((await IntakeChatRepo.findReplyState(messageId))?.replyStatus !== "PENDING") throw err;
        logger.info("Intake interview turn: the case changed, answering again", { caseId, messageId, step });
        return send();
      });
      const answer = result.messages.find(m => "replyToId" in m && m.replyToId === messageId);
      const privateAnswer = result.accountMessages.find(m => m.role === "assistant");
      if (job.audioS3Key) {
        emit("chat:voice-transcribed");
        // A recorded note isn't in the case and isn't read aloud (#926).
        if (answer && !("replyUnavailable" in answer && answer.replyUnavailable)) {
          try {
            const audio = await synthesizeSpeechToBuffer(toSpeechPlainText(answer.text));
            const key = "voice-messages/" + caseId + "/" + answer.id + "-reply.mp3";
            await uploadToS3(key, audio, "audio/mpeg");
            await IntakeChatRepo.setReplyAudio(answer.id, key);
          } catch (err) { logger.warn("Intake voice reply unavailable", { err, messageId }); }
        }
      }
      emit("chat:done", { assistantMessageId: answer?.id ?? privateAnswer?.id, conversationId: result.id,
        ...(result.accountMessages.length && { accountMessages: result.accountMessages }) });
    } catch (err) {
      if (await IntakeChatRepo.endPendingTurn(messageId, caseId, "FAILED")) {
        // Never the error itself: a provider's or the database's message can repeat the client's words.
        logger.warn("Intake interview turn failed", { caseId, messageId, step, error: err instanceof Error ? err.name : typeof err,
          code: (err as { code?: unknown } | null)?.code });
        // Their own words go back to them, since the case keeps none of a failed turn.
        emit("chat:error", { message: "Couldn't finish this turn. Please try again.", ...(text && { text }) });
      }
    }
  }
}
