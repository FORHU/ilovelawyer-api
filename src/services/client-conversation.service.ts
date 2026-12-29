import { randomUUID } from "crypto";
import { getProxyFileUrl } from "../utils/s3";
import { Prisma, type ClientConversationTurn } from "@prisma/client";
import prisma from "../lib/prisma";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientIntakeSvc from "./client-intake.service";
import GraphifyEventsSvc from "./graphify-events.service";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { openIntakeMessage, sealIntakeMessageContent, sealIntakeSuggestions } from "../utils/intake-message-content";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { attachmentStatusReply, previousAccountAttachments } from "../utils/conversation-attachments";
import { readConversationProposal, withoutSuggestedReplies, type ConversationProposal } from "../utils/client-conversation-turn";
import type { FactEdit } from "../utils/client-question-turn";
import { chooseScopedFiling, filedContent, filingPassage, leftOutContent, offCaseReason, refersToEarlierPassage, reviewedFilingPassage, storedScope, type FilingScope } from "../utils/conversation-filing";
import { assertCaseFilingReviewed, caseFilingReviews } from "./client-filing-audit.service";
import { intakeFacts, storyTitle } from "../utils/client-intake-extract";
import { FORM_NOTE_ID, formNoteText } from "../utils/intake-form-note";
import ClientIntakeRepo from "../repositories/client-intake.repository";
import { OTHER_CASE_AREA } from "../constants/case-area.constants";
import { defaultCaseLanguage } from "../utils/case-analysis-language";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import { conversationEvidence } from "./intake-case-map.service";
import { scopedDocuments, type MessageScope } from "../utils/message-scope";
import { visibleIntakeReplies, replyLabels } from "../utils/intake-reply-choices";
import { conversationLanguage, appliedReceipt, assessConversation, checkedSpeech, clarifyCaseFiling, rewriteConversationAnswer, unavailableAnswer } from "./client-conversation-answer.service";
import {
  fileConversationEdits,
  independentConversationAnswer,
  reviewConversationEdits,
  sealConversationEdits,
} from "./client-conversation-corrections.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

type Scope = { workspace: ClientWorkspace; userId: string };
type Destination = "current" | "new" | "unfiled" | "existing";
type TurnInput = { id: string; text?: string; documentIds?: string[]; language?: string; scope?: MessageScope };
type Db = Prisma.TransactionClient;
const draftLabel = "ClientConversationTurn.draft";
const titleLabel = "ClientConversation.title";
const missing = () => new HttpError("Conversation not found.", 404);
const changed = () => new HttpError("The conversation changed. Reopen it and try again.", 409, "CONVERSATION_CHANGED");
const docFields = { id: true, name: true, ragStatus: true, caseId: true, extractionRevision: true } as const;
const owner = ({ workspace, userId }: Scope) => ({ organizationId: workspace.id, userId });
const accessible = (scope: Scope): Prisma.ClientConversationWhereInput => ({
  ...owner(scope),
  OR: [{ caseId: null }, { case: { ...owner(scope), status: "ACTIVE", clientPurgeAt: null } }],
});
const redact = (scope: Scope, text: string) => maskResidentNumbers(text, scope.workspace.tenantCode);
const opened = (value: string) => openIntakeMessage({ content: value })?.content ?? "";

export async function ownConversation(scope: Scope, id: string, db: Db = prisma) {
  const row = await db.clientConversation.findFirst({ where: { id, ...accessible(scope) } });
  if (!row) throw missing();
  return row;
}

function turnMessages(turn: ClientConversationTurn) {
  const user = {
    id: turn.id,
    role: "user",
    text: opened(turn.text),
    ...(turn.accountAudioKey && { audioUrl: getProxyFileUrl(turn.accountAudioKey, { disposition: "inline" }) }),
    documentIds: turn.documentIds,
    suggestions: [] as string[],
    draft: null as string | null,
    filingPending: turn.filing === "pending",
    createdAt: turn.createdAt,
  };
  const answer = openIntakeMessage({ content: turn.reply, suggestions: turn.suggestions });
  if (!answer?.content) return [user];
  return [
    user,
    {
      id: turn.replyId,
      role: "assistant",
      replyToId: turn.id,
      replyNeedsRetry: turn.replyNeedsRetry,
      replyUnavailable: turn.replyUnavailable,
      text: answer.content,
      documentIds: [],
      suggestions: answer.suggestions,
      draft: openIntakeField(turn.draft, draftLabel),
      filingPending: false,
      createdAt: new Date(turn.createdAt.getTime() + 1),
    },
  ];
}

/** The recorded note of each turn filed in this case whose reply couldn't be written. The note is never
 * copied into the case (#926), so it is shown from the turn itself, right after the client's message. */
export function recordedNotes(turns: ClientConversationTurn[], caseId: string, onCase: Set<string>) {
  return turns
    .filter(t => t.filedCaseId === caseId && t.replyUnavailable && onCase.has(t.id) && !onCase.has(t.replyId))
    .flatMap(t => turnMessages(t).flatMap(m => "replyToId" in m ? [m] : []));
}

/** A recorded note says nothing about the case, so it is never history for a model to read (#926). */
const spoken = (m: object) => !("replyUnavailable" in m && m.replyUnavailable);

export async function conversationState(scope: Scope, id: string, viewCaseId?: string, includeHistoricalChoices = false) {
  const row = await ownConversation(scope, id);
  const caseId = row.caseId;
  if (viewCaseId && caseId !== viewCaseId) throw missing();
  const review = caseId ? (await caseFilingReviews([caseId])).get(caseId) : undefined;
  if (viewCaseId && review?.quarantine) throw new HttpError("This older filing needs a privacy review.", 409, "FILING_REVIEW_REQUIRED");
  const [turns, legacy, docs] = await Promise.all([
    prisma.clientConversationTurn.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    caseId && !review?.quarantine ? IntakeChatRepo.listByCase(caseId) : [],
    prisma.document.findMany({
      where: {
        ...owner(scope),
        status: "ACTIVE",
        ...(viewCaseId ? { caseId: viewCaseId } : { OR: [{ conversationUpload: { conversationId: id } }, ...(caseId ? [{ caseId }] : [])] }),
      },
      select: docFields,
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const recorded = viewCaseId ? [] : turns.flatMap(turnMessages);
  const caseDrafts = new Map(turns.filter(t => t.filedCaseId === viewCaseId && t.filedDraft).map(t => [t.replyId, t.filedDraft]));
  const filedAnswers = new Map(turns.filter(t => t.filedCaseId === viewCaseId).map(t => [t.replyId, t]));
  const visible = new Set(recorded.map((m) => m.id));
  const notes = viewCaseId ? recordedNotes(turns, viewCaseId, new Set(legacy.map(m => m.id))) : [];
  const messages = [
    ...recorded,
    ...notes,
    ...legacy
      .filter((m) => (m.role === "user" || m.role === "assistant") && !visible.has(m.id))
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.content,
        replyToId: filedAnswers.get(m.id)?.id,
        replyNeedsRetry: filedAnswers.get(m.id)?.replyNeedsRetry ?? false,
        replyUnavailable: false,
        documentIds: m.documentIds,
        suggestions: m.suggestions,
        draft: openIntakeField(caseDrafts.get(m.id) ?? null, draftLabel),
        filingPending: false,
        createdAt: m.createdAt,
      })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  return {
    id,
    caseId,
    title: openIntakeField(row.title, titleLabel),
    filingReview: review,
    updatedAt: row.updatedAt,
    revision: row.revision,
    messages: includeHistoricalChoices ? messages : messages.map(m => ({ ...m, suggestions: visibleIntakeReplies(m.suggestions) })),
    documents: docs,
  };
}

/** A source opened from a case always resolves against its filed transcript, including transfers. */
export async function caseConversationSource(scope: Scope, caseId: string, messageId: string) {
  await ClientCaseSvc.load(scope.workspace, caseId);
  await assertCaseFilingReviewed(caseId);
  const row = await prisma.intakeMessage.findFirst({
    where: { caseId, id: messageId, role: "user", userId: scope.userId, OR: [{ replyStatus: null }, { replyStatus: "DONE" }] },
    select: { id: true, role: true, content: true, documentIds: true },
  });
  const message = row && openIntakeMessage(row);
  if (!message) throw new HttpError("Case source not found.", 404);
  return { id: message.id, role: message.role, text: message.content, documentIds: message.documentIds };
}

export async function listConversations(scope: Scope) {
  const rows = await prisma.clientConversation.findMany({
    where: {
      ...accessible(scope),
      AND: {
        OR: [{ caseId: { not: null } }, { turns: { some: {} } }, { uploads: { some: { documentId: { not: null } } } }],
      },
    },
    orderBy: [{ updatedAt: "desc" }, { id: "asc" }],
    select: { id: true, caseId: true, title: true, updatedAt: true },
  });
  const reviews = await caseFilingReviews(rows.flatMap(r => r.caseId ? [r.caseId] : []));
  return { conversations: rows.map((r) => ({ ...r,
    title: r.caseId && reviews.get(r.caseId)?.quarantine ? null : openIntakeField(r.title, titleLabel),
    filingReview: r.caseId ? reviews.get(r.caseId) : undefined,
  })) };
}

export async function openConversation(scope: Scope, id: string, caseId?: string) {
  const c = caseId ? await ClientCaseSvc.load(scope.workspace, caseId) : undefined;
  const own = owner(scope);
  const existing = () =>
    prisma.clientConversation.findFirst({ where: { ...own, OR: [{ id }, ...(caseId ? [{ caseId }] : [])] } });
  let row = await existing();
  if (!row) {
    try {
      row = await prisma.clientConversation.create({
        data: { id, ...own, caseId, title: c ? sealIntakeField(c.caseName, titleLabel, true) : null },
      });
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
      row = await existing();
      if (!row) throw missing();
    }
  }
  if (caseId && row.caseId !== caseId) throw changed();
  return conversationState(scope, row.id, caseId);
}

async function newCase(scope: Scope, tx: Db, title: string) {
  // This route runs only in a client-owned personal workspace. Preserve its normal case defaults.
  const creator = await tx.user.findUniqueOrThrow({ where: { id: scope.userId }, select: { name: true, username: true } });
  return tx.case.create({
    data: {
      ...owner(scope),
      caseName: title,
      createdByName: creator.name || creator.username,
      caseAreas: [OTHER_CASE_AREA],
      clientCaseAreas: [OTHER_CASE_AREA],
      language: defaultCaseLanguage(scope.workspace.tenantCode),
    },
    select: { id: true },
  });
}

async function fileTurns(tx: Db, scope: Scope, caseId: string, turns: ClientConversationTurn[], includeReplies = true,
  onFiled?: (turn: ClientConversationTurn, edits: FactEdit[]) => Promise<void>) {
  const ids = new Set<string>();
  for (const t of turns) {
    const original = opened(t.text);
    const approval = storedScope(t.filingScope, original, t.documentIds);
    if (!approval) throw changed();
    const text = filedContent(original, approval);
    const docs = approval.documentIds;
    if (!text && !docs.length) throw changed();
    if (docs.length) {
      const assigned = await tx.document.updateMany({
        where: { id: { in: docs }, ...owner(scope), status: "ACTIVE",
          OR: [{ caseId: null, conversationUpload: { conversationId: t.conversationId } }, { caseId }] },
        data: { caseId },
      });
      if (assigned.count !== docs.length) throw changed();
      docs.forEach(id => ids.add(id));
    }
    await tx.intakeMessage.create({ data: {
      id: t.id, caseId, userId: scope.userId, role: "user", content: sealIntakeMessageContent(text),
      documentIds: docs, createdAt: t.createdAt, replyStatus: "DONE",
    } });
    const applied = await fileConversationEdits(tx, scope, caseId, t.id, t.corrections);
    if (onFiled) await onFiled(t, applied);
    // The recorded note is never part of the case, so it never reaches the story or its facts (#926).
    const copyAnswer = includeReplies && approval.full && !t.replyUnavailable;
    const answer = copyAnswer && onFiled ? await tx.clientConversationTurn.findUniqueOrThrow({ where: { id: t.id } }) : t;
    if (copyAnswer) await tx.intakeMessage.create({ data: {
      id: t.replyId, caseId, role: "assistant", content: answer.reply, suggestions: answer.suggestions,
      parentMessageId: t.id, createdAt: new Date(t.createdAt.getTime() + 1),
    } });
    await tx.clientConversationTurn.update({
      where: { id: t.id }, data: { filedCaseId: caseId, filing: "filed", filedDraft: copyAnswer ? answer.draft : null },
    });
  }
  return [...ids];
}

async function afterFiling(scope: Scope, caseId: string, ids: string[]) {
  const ready = ids.length
    ? await prisma.document.findMany({
        where: { caseId, id: { in: ids }, ragStatus: "READY", status: "ACTIVE" },
        select: { id: true },
      })
    : [];
  for (const doc of ready) GraphifyEventsSvc.documentReady(doc.id, caseId);
  await ClientIntakeSvc.scheduleAuto(caseId, scope.userId, "chat");
}

/** Which part of answering a turn is running, so a failure can be logged without any of its text (#908). */
export type TurnStep = "read" | "answer" | "review" | "rewrite" | "save";

type LegacyTurn = {
  expectedRevision?: number;
  question?: { id: string; text: string };
  questionVersion?: Date;
  reservation?: { caseId: string; audioKey?: string };
  openingSourceId?: string;
  onStep?: (step: TurnStep) => void;
};

export async function sendConversationTurn(scope: Scope, id: string, input: TurnInput, viewCaseId?: string, legacy?: LegacyTurn) {
  const state = await conversationState(scope, id, undefined, true);
  if (viewCaseId && state.caseId !== viewCaseId) throw missing();
  const text = redact(scope, input.text?.trim() ?? "");
  const docIds = [...new Set(input.documentIds ?? [])];
  const prior = await prisma.clientConversationTurn.findUnique({ where: { id: input.id } });
  if (prior) {
    if (
      prior.conversationId !== id ||
      opened(prior.text) !== text ||
      JSON.stringify(prior.documentIds) !== JSON.stringify(docIds)
    )
      throw changed();
    if (!prior.replyNeedsRetry) return turnResult(scope, id, input.id, viewCaseId);
  }
  if (!prior && legacy?.expectedRevision !== undefined && legacy.expectedRevision !== state.revision) throw changed();
  const reservation = legacy?.reservation;
  if (reservation && reservation.caseId !== state.caseId) throw missing();
  if (legacy?.openingSourceId && (legacy.openingSourceId !== input.id || !state.caseId)) throw missing();
  // Keep the time the client spoke, before model review or a later choice of case.
  // The location-revision trigger uses the same PostgreSQL clock at millisecond precision.
  const sourceTime = prior ? prior.createdAt : (await prisma.$queryRaw<{ at: Date }[]>`SELECT
    (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3) AS at`)[0]!.at;
  const version = state.caseId ? await prisma.case.findFirstOrThrow({
    where: { id: state.caseId, ...owner(scope), status: "ACTIVE", clientPurgeAt: null }, select: { updatedAt: true, notes: true },
  }) : null;
  async function checkCaseVersion(tx: Db) {
    if (!version || !state.caseId) return;
    const [row] = await tx.$queryRaw<{ updatedAt: Date }[]>`SELECT "updatedAt" FROM "Case"
      WHERE id = ${state.caseId} AND "organizationId" = ${scope.workspace.id} AND "userId" = ${scope.userId} FOR UPDATE`;
    if (row?.updatedAt.getTime() !== version.updatedAt.getTime()) throw changed();
  }
  const ownedDocuments = state.documents.filter((d) => d.caseId === null || d.caseId === state.caseId);
  if (!prior && docIds.some((id) => !ownedDocuments.some((d) => d.id === id)))
    throw new HttpError("Attachment is unavailable in this conversation.", 404);
  const turns = await prisma.clientConversationTurn.findMany({ where: { conversationId: id },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const privateIds = new Set<string>();
  let paused = false;
  const candidateHistory: { id: string; role: string; text: string; draft: null; documentIds: string[] }[] = [];
  for (const turn of turns) {
    const original = opened(turn.text);
    const approval = storedScope(turn.filingScope, original, turn.documentIds);
    paused = approval?.paused ?? filingPassage(original, [], paused).record.paused;
    for (const doc of turn.documentIds) {
      if (turn.filing === "declined" || !approval?.documentIds.includes(doc)) privateIds.add(doc);
    }
    if (!state.caseId && !turn.filedCaseId && turn.filing === "candidate" && approval) {
      candidateHistory.push({ id: turn.id, role: "user", text: filedContent(original, approval), draft: null, documentIds: [] });
    }
  }
  const selectedDocs = ownedDocuments.filter(d => docIds.includes(d.id))
    .map(d => ({ id: d.id, name: d.name, inCase: !!state.caseId && d.caseId === state.caseId }));
  const offered = filingPassage(text, selectedDocs, paused, privateIds);
  let filingScope = offered;
  // Replies to this turn may stay in the account. A reply filed in a case can only have read
  // case-visible history and attachments. Unattached account uploads are never implicit evidence.
  const available = ownedDocuments.filter(d => d.caseId === state.caseId && d.caseId !== null || docIds.includes(d.id));
  const caseView = state.caseId ? await conversationState(scope, id, state.caseId, true) : null;
  const history = (caseView?.messages ?? candidateHistory).filter(m => m.id !== input.id && spoken(m) && (m.text || m.documentIds.length)).slice(-80)
    .map(m => ({ id: m.id, role: m.role, text: m.text, draft: m.draft, documentIds: m.documentIds }));
  const intake = state.caseId ? await ClientIntakeSvc.get(scope.workspace, state.caseId) : null;
  const facts = intake ? intakeFacts(intake) : undefined;
  // Until the form is read, the facts don't have what the client wrote on it. Once they do, only they
  // are given: they carry the client's later corrections and the form's own words don't.
  const formNote = formNoteText(version?.notes);
  const formRead = !formNote || !state.caseId || facts?.provenance.some(p => p.sources.some(s => s.messageId === FORM_NOTE_ID)) ||
    (intake?.status === "READY" && await ClientIntakeRepo.hasReadFormNote(state.caseId, formNote));
  const unreadForm = formRead ? "" : formNote;
  const known = facts && { ...facts, ...(unreadForm && { clientWroteOnCaseForm: unreadForm }) };
  // The Interview's scope chip: one document, or a general question, reads less than the whole case.
  const scoped = scopedDocuments(input.scope, available, docIds);
  const evidence = await conversationEvidence(state.caseId, scoped.documents, text, docIds, {
    ...owner(scope),
    conversationId: id,
  });
  const context = {
    site: scope.workspace.tenantCode,
    language: prior ? prior.replyLanguage ?? undefined : input.language,
    caseTitle: caseView?.title ?? null,
    hasCase: !!state.caseId,
    ...(legacy?.question && { earlierQuestion: legacy.question }),
    ...(scoped.askedAbout && { askedAbout: scoped.askedAbout }),
    known,
    history: prior ? history.filter(m => m.id !== prior.id && m.id !== prior.replyId) : history,
    availableDocuments: scoped.documents.map((d) => ({ id: d.id, name: d.name, status: d.ragStatus })),
    evidence,
    latest: { text, documentIds: docIds },
  };
  // Private chat can refer back to earlier questions and replies. This context is only used
  // after the filing decision, and a reply that reads it is never copied into a case.
  const earlierMessages = state.messages.filter(m => !prior || m.createdAt < prior.createdAt);
  const accountHistory = earlierMessages.filter(spoken).slice(-80).map(m => ({ id: m.id, role: m.role, text: m.text, draft: m.draft, documentIds: m.documentIds }));
  // Previous account attachments are useful in private chat, including when this same
  // turn opens a case. They are never added to the filing decision or the selected IDs.
  const suppliedIds = new Set(earlierMessages.filter(m => m.role === "user").flatMap(m => m.documentIds));
  const referenced = !viewCaseId && !docIds.length ? previousAccountAttachments(ownedDocuments, suppliedIds, text) : [];
  async function accountAnswerContext(readHistory: boolean) {
    if (!referenced.length) return readHistory ? { ...context, history: accountHistory } : context;
    const evidence = await conversationEvidence(state.caseId, referenced, text, [referenced[0].id], { ...owner(scope), conversationId: id });
    return { ...context, evidence, history: readHistory ? accountHistory : history,
      availableDocuments: referenced.map(d => ({ id: d.id, name: d.name, status: d.ragStatus })),
    };
  }
  async function answerFromContext(readHistory: boolean, edits: FactEdit[], feedback?: string, requestedDraft = false,
    allowAccountFiles = true, suggestedReplies: string[] = []) {
    const uploads = allowAccountFiles ? referenced : [];
    const local = attachmentStatusReply(uploads, text, scope.workspace.tenantCode, context.language);
    if (uploads.length > 1 && local) return { ...local, incompleteDraft: requestedDraft };
    const approved = await rewriteConversationAnswer(scope, state.caseId, allowAccountFiles ? await accountAnswerContext(readHistory) : context,
      edits, uploads.length ? undefined : feedback, requestedDraft, suggestedReplies);
    return approved ?? (local && { ...local, incompleteDraft: requestedDraft });
  }
  if (prior) {
    const copiedReply = prior.filedCaseId && caseView?.messages.some(m => m.id === prior.replyId);
    const accountContext = !viewCaseId && !copiedReply;
    const revised = await answerFromContext(!prior.filedCaseId, [], undefined, prior.draftNeedsRetry, accountContext);
    if (revised) {
      await prisma.$transaction(async tx => {
        const advanced = await tx.clientConversation.updateMany({ where: { id, ...accessible(scope), revision: state.revision },
          data: { revision: { increment: 1 } } });
        if (!advanced.count) {
          const current = await tx.clientConversationTurn.findUnique({ where: { id: prior.id } });
          if (current && !current.replyNeedsRetry) return;
          throw changed();
        }
        await checkCaseVersion(tx);
        const receipt = prior.appliedReceipt ? opened(prior.appliedReceipt) : "";
        const reply = sealIntakeMessageContent(redact(scope, [receipt, revised.reply].filter(Boolean).join("\n\n")));
        const suggestions = sealIntakeSuggestions(revised.suggestions.map(s => redact(scope, s)));
        const draft = revised.draft ? sealIntakeField(redact(scope, revised.draft), draftLabel, true) : null;
        const copied = prior.filedCaseId && prior.filedCaseId === state.caseId ? await tx.intakeMessage.updateMany({
          where: { id: prior.replyId, caseId: prior.filedCaseId, parentMessageId: prior.id, role: "assistant" },
          data: { content: reply, suggestions },
        }) : null;
        // A recorded note was never copied into the case (#926). A reply written now from the case alone
        // goes in its place, as fileTurns would have copied it.
        const added = !!copied && !copied.count && prior.replyUnavailable && !accountContext &&
          !!storedScope(prior.filingScope, opened(prior.text), prior.documentIds)?.full;
        if (added) await tx.intakeMessage.create({ data: {
          id: prior.replyId, caseId: prior.filedCaseId!, role: "assistant", content: reply, suggestions,
          parentMessageId: prior.id, createdAt: new Date(prior.createdAt.getTime() + 1),
        } });
        const draftNeedsRetry = !!revised.incompleteDraft && !prior.draft;
        await tx.clientConversationTurn.update({ where: { id: prior.id },
          data: { reply, suggestions, replyNeedsRetry: draftNeedsRetry, replyUnavailable: false, draftNeedsRetry, ...(!prior.draft && { draft }),
            ...((copied?.count || added) && !prior.filedDraft ? { filedDraft: draft } : {}) } });
      });
    }
    return turnResult(scope, id, input.id, viewCaseId);
  }
  /** A reply that repeats a rejected value can present it as recorded or true, so it is never delivered as kept. */
  function repeatsRejectedEdit(reply: string, proposedEdits: unknown[], acceptedEdits: FactEdit[]) {
    const kept = new Set(acceptedEdits.flatMap(e => [e.value, ...(e.people ?? []).map(p => p.name)]).map(v => v.trim().toLocaleLowerCase()));
    const said = reply.toLocaleLowerCase();
    return proposedEdits.some(edit => {
      if (!edit || typeof edit !== "object") return false;
      const { value, people } = edit as { value?: unknown; people?: unknown };
      const names = Array.isArray(people) ? people.map(p => p && typeof p === "object" ? (p as { name?: unknown }).name : undefined) : [];
      return [value, ...names].some(v => typeof v === "string" && v.trim().length > 1 &&
        !kept.has(v.trim().toLocaleLowerCase()) && said.includes(v.trim().toLocaleLowerCase()));
    });
  }
  async function propose(retry = false) {
    const payload = retry ? { ...context, responseFormat: "Return a single JSON object with reply, connection, edits, suggestions, draft and relatedTurnIds. Everything must be inside the object." } : context;
    const raw = await callChatWonderRest("[intake conversation] " + JSON.stringify({ ...payload, replyMenu: replyLabels[conversationLanguage(scope, context)] }), await getChatWonderSessionId(),
      undefined, scope.workspace.tenantCode, { audience: "clients", replyLanguage: input.language,
        usage: { feature: "clientIntakeConversation", userId: scope.userId, caseId: state.caseId } });
    return readConversationProposal(String(raw.response ?? raw.intermediate_response ?? ""));
  }
  const unreadable = (error: unknown) => error instanceof HttpError && error.code === "INTAKE_TURN_INVALID";
  let unread = false;
  legacy?.onStep?.("answer");
  const proposal = await propose().catch(error => {
    if (unreadable(error)) return propose(true);
    throw error;
  }).catch((error): ConversationProposal => {
    // The Interview has no one waiting on the request to resend it, so it always gets a reply (#908):
    // the review and the rewrite below still run, and nothing is filed on this guess of a connection.
    if (!reservation || !unreadable(error)) throw error;
    unread = true;
    return { ...unavailableAnswer(scope, context), connection: "unclear", relatedTurnIds: [], edits: [] };
  });
  legacy?.onStep?.("review");
  const assessment = await assessConversation(scope, state.caseId, context, filingScope.text, proposal, proposal.edits);
  filingScope = reviewedFilingPassage(text, offered, assessment?.filing);
  if (filingScope.undecided && state.caseId && proposal.connection !== "private") {
    filingScope = reviewedFilingPassage(text, offered, await clarifyCaseFiling(scope, state.caseId, context));
  }
  const candidates = [...new Map([...proposal.edits, ...(assessment?.missingEdits ?? [])]
    .map(edit => [JSON.stringify(edit), edit])).values()];
  const earlierSuggestions = new Set((viewCaseId && caseView ? caseView.messages : state.messages)
    .filter(m => m.role === "assistant").flatMap(m => m.suggestions));
  const factText = withoutSuggestedReplies(filingScope.text, earlierSuggestions);
  const { accepted, rejected } = await reviewConversationEdits(scope, state.caseId, factText, factText ? candidates : [],
    assessment?.correctionRequested || candidates.some(e => e && typeof e === "object" && ("previous" in e || "replace" in e)) ? known : undefined);
  const filing = chooseScopedFiling(state.caseId, proposal.connection, filingScope);
  const readAccountHistory = !viewCaseId && filing !== "new" && filing !== "current" &&
    accountHistory.some(m => !history.some(h => h.id === m.id && h.text === m.text));
  const checked = assessment ? checkedSpeech(proposal, assessment) : null;
  const suggestedReplies = checked?.suggestions.length ? checked.suggestions :
    assessment?.suggestedReply ? [assessment.suggestedReply] : [];
  const corrections = sealConversationEdits(accepted);
  let answerUnavailable = false;
  let replyNeedsRetry = false;
  let draftNeedsRetry = false;
  legacy?.onStep?.("rewrite");
  if (unread || referenced.length || readAccountHistory || rejected || !assessment || assessment.reply === "rewrite" || assessment.draft === "rewrite") {
    const keptReply = !unread && !referenced.length && !readAccountHistory && rejected && assessment?.reply === "keep" && assessment.draft !== "rewrite";
    const answer = keptReply ? await independentConversationAnswer(
      scope,
      state.caseId,
      text,
      proposal.reply,
      accepted,
      evidence,
      context.availableDocuments,
      suggestedReplies,
      input.language,
    ) : null;
    const rewritten = answer && checked ? null :
      await answerFromContext(readAccountHistory, accepted, assessment?.feedback, assessment?.draft === "rewrite", true, suggestedReplies);
    let revised = answer && checked ? { ...answer, draft: checked.draft } : rewritten;
    // The reviewer kept this reply and only a fact edit failed (#899). Before falling back, check the
    // reply again against the accepted edits alone, and deliver it if that final review keeps it.
    let keptCheck: "keep" | "rewrite" | "unavailable" | undefined;
    if (!revised && keptReply && checked?.reply.trim() && !repeatsRejectedEdit(checked.reply, candidates, accepted)) {
      const check = await assessConversation(scope, state.caseId, context, "", checked, accepted, true);
      keptCheck = check ? check.reply : "unavailable";
      if (check?.reply === "keep") revised = checkedSpeech(checked, check);
    }
    if (!revised) {
      // Steps only, never text: replies and edits repeat the client's story.
      logger.warn("Client conversation: reply unavailable", { caseId: state.caseId, site: scope.workspace.tenantCode,
        firstAnswer: unread ? "unreadable" : "ok",
        review: assessment ? assessment.reply : "unavailable", rejectedEdit: !!rejected,
        independentAnswer: keptReply ? answer ? "ok" : "unavailable" : "skipped",
        rewrite: answer && checked ? "skipped" : rewritten ? "ok" : "unavailable", keptReplyCheck: keptCheck ?? "skipped" });
    }
    draftNeedsRetry = revised ? "incompleteDraft" in revised && !!revised.incompleteDraft : assessment?.draft === "rewrite";
    answerUnavailable = !revised;
    replyNeedsRetry = answerUnavailable || draftNeedsRetry;
    Object.assign(proposal, revised ?? unavailableAnswer(scope, context));
  } else if (checked) {
    if (!checked.suggestions.length && suggestedReplies.length) {
      // The reviewer can propose new wording. A separate reader must approve it against the delivered answer.
      const candidate = { ...checked, suggestions: suggestedReplies };
      const check = await assessConversation(scope, state.caseId, context, "", candidate, accepted, true);
      if (check?.reply === "keep") checked.suggestions = checkedSpeech(candidate, check).suggestions;
    }
    Object.assign(proposal, checked);
  }
  async function acknowledge(tx: Db, turn: ClientConversationTurn, edits: FactEdit[]) {
    if (!assessment?.correctionRequested && !(rejected && answerUnavailable)) return;
    const receipt = appliedReceipt(scope, context, edits, !!assessment?.correctionRequested);
    if (!receipt) return;
    // With no reply the client sees only the recorded note (#926). The receipt opens the reply once one is written.
    if (answerUnavailable) {
      await tx.clientConversationTurn.update({ where: { id: turn.id }, data: { appliedReceipt: sealIntakeMessageContent(receipt) } });
      return;
    }
    const content = sealIntakeMessageContent(redact(scope, [receipt, proposal.reply].join("\n\n")));
    await tx.clientConversationTurn.update({ where: { id: turn.id }, data: { reply: content, appliedReceipt: sealIntakeMessageContent(receipt) } });
  }
  const title = storyTitle(
    filingScope.text ||
      filingScope.documentIds
        .map((id) => available.find((d) => d.id === id)?.name)
        .filter(Boolean)
        .join(", "),
  );
  legacy?.onStep?.("save");
  const result = await prisma.$transaction(async (tx) => {
    const advanced = await tx.clientConversation.updateMany({
      where: { id, ...accessible(scope), revision: state.revision },
      data: { revision: { increment: 1 } },
    });
    if (!advanced.count) {
      const duplicate = await tx.clientConversationTurn.findUnique({ where: { id: input.id } });
      if (
        duplicate?.conversationId === id &&
        opened(duplicate.text) === text &&
        JSON.stringify(duplicate.documentIds) === JSON.stringify(docIds)
      )
        return null;
      throw changed();
    }
    await checkCaseVersion(tx);
    if (legacy?.questionVersion && state.caseId) {
      const [questions] = await tx.$queryRaw<{ updatedAt: Date }[]>`SELECT "updatedAt" FROM "CaseQuestions" WHERE "caseId" = ${state.caseId} FOR UPDATE`;
      if (questions?.updatedAt.getTime() !== legacy.questionVersion.getTime()) throw changed();
    }
    if (reservation) {
      const taken = await tx.intakeMessage.deleteMany({ where: { id: input.id, caseId: reservation.caseId, role: "user",
        userId: scope.userId, replyStatus: "PENDING" } });
      if (!taken.count) throw changed();
    }
    if (legacy?.openingSourceId && state.caseId) {
      const source = await tx.intakeMessage.findFirst({ where: { id: input.id, caseId: state.caseId, userId: scope.userId,
        role: "user", replyStatus: null }, select: { content: true } });
      if (!source || opened(source.content) !== text) throw changed();
      await tx.intakeMessage.delete({ where: { id: input.id } });
      if (!filingScope.full) {
        const safeTitle = filingScope.text ? title : "Case";
        const renamed = await tx.case.updateMany({ where: { id: state.caseId, caseName: storyTitle(text) }, data: { caseName: safeTitle } });
        if (renamed.count) await tx.clientConversation.update({ where: { id }, data: { title: sealIntakeField(safeTitle, titleLabel, true) } });
      }
    }
    const turn = await tx.clientConversationTurn.create({
      data: {
        id: input.id,
        conversationId: id,
        replyId: randomUUID(),
        createdAt: sourceTime,
        text: sealIntakeMessageContent(text),
        reply: sealIntakeMessageContent(redact(scope, proposal.reply)),
        replyNeedsRetry,
        replyUnavailable: answerUnavailable,
        draftNeedsRetry,
        replyLanguage: input.language,
        suggestions: sealIntakeSuggestions(proposal.suggestions.map((s) => redact(scope, s))),
        draft: proposal.draft ? sealIntakeField(redact(scope, proposal.draft), draftLabel, true) : null,
        documentIds: docIds,
        filing,
        accountAudioKey: reservation?.audioKey,
        filingScope: filing === "declined" && proposal.connection === "private" ? { ...filingScope.record, withheld: true } : filingScope.record,
        corrections,
      },
    });
    const target = filing === "new" ? (await newCase(scope, tx, title)).id : filing === "current" ? state.caseId : null;
    if (filing === "new" || !state.title)
      await tx.clientConversation.update({
        where: { id },
        data: { title: sealIntakeField(target ? title : storyTitle(text), titleLabel, true), ...(filing === "new" && { caseId: target }) },
      });
    if (!target) return null;
    const related =
      filing === "new" && proposal.relatedTurnIds.length
        ? await tx.clientConversationTurn.findMany({
            where: { conversationId: id, id: { in: proposal.relatedTurnIds }, filing: "candidate", filedCaseId: null },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })
        : [];
    const supported = related.filter(t => {
      const prior = storedScope(t.filingScope, opened(t.text), t.documentIds);
      // Discussing a prior upload, even by its exact filename, does not attach it to the case.
      if (!prior || prior.documentIds.some(doc => !filingScope.documentIds.includes(doc))) return false;
      const alternatives = candidateHistory.filter(candidate => candidate.id !== t.id).map(candidate => candidate.text);
      return refersToEarlierPassage(filingScope.text, filedContent(opened(t.text), prior),
        ownedDocuments.filter(d => prior.documentIds.includes(d.id)).map(d => d.name), alternatives);
    });
    const priorFiles = await fileTurns(tx, scope, target, supported, false);
    // Pre-case candidate history has no destination until explicitly linked to this particular case.
    const historyFiled = candidateHistory.every(m => supported.some(t => t.id === m.id));
    const ids = await fileTurns(tx, scope, target, [turn], historyFiled && !referenced.length, (t, edits) => acknowledge(tx, t, edits));
    if (reservation?.audioKey && filingScope.full) {
      await tx.intakeMessage.update({ where: { id: turn.id }, data: { audioKey: reservation.audioKey } });
    }
    return { target, ids: [...priorFiles, ...ids] };
  });
  if (result) await afterFiling(scope, result.target, result.ids);
  return turnResult(scope, id, input.id, viewCaseId);
}

/** A turn's messages with why they, or a part of the client's, aren't on the case (#927). The
 * reason stands on the reply too: it can be all that is left of the turn outside the case. With a
 * partly filed message it carries the words left out, so the client can see what adding would add. */
function accountTurnMessages(turn: ClientConversationTurn) {
  const text = opened(turn.text);
  const scope = storedScope(turn.filingScope, text, turn.documentIds);
  const reason = offCaseReason(turn, scope, text);
  return turnMessages(turn).map(m => ({ ...m, offCaseReason: reason, ...(reason === "partial" && scope && { leftOut: leftOutContent(text, scope) }) }));
}

async function turnResult(scope: Scope, id: string, turnId: string, viewCaseId?: string) {
  const state = await conversationState(scope, id, viewCaseId);
  if (!viewCaseId) return { ...state, accountMessages: [] };
  const accountTurn = await prisma.clientConversationTurn.findFirst({ where: { id: turnId, conversationId: id } });
  const filed = new Set(state.messages.map(m => m.id));
  const accountMessages = accountTurn ? accountTurnMessages(accountTurn).filter(m => !filed.has(m.id))
    .map(m => ({ ...m, suggestions: visibleIntakeReplies(m.suggestions) })) : [];
  return { ...state, accountMessages };
}

/** What was said about a case but never added to it: general, private or undecided turns, and the
 * replies to turns that were only partly added (#908). For the person who wrote them only. A
 * message they deleted from the case, or moved to another one, is not brought back. */
export async function unfiledCaseMessages(scope: Scope, caseId: string) {
  const [opening, turns, rows] = await Promise.all([
    prisma.case.findFirst({ where: { id: caseId, ...owner(scope), status: "ACTIVE", clientPurgeAt: null }, select: { createdAt: true } }),
    prisma.clientConversationTurn.findMany({
      where: { conversation: { caseId, ...owner(scope) }, OR: [{ filedCaseId: null }, { filedCaseId: caseId }] },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    prisma.intakeMessage.findMany({ where: { caseId }, select: { id: true } }),
  ]);
  if (!opening) return [];
  const onCase = new Set(rows.map(r => r.id));
  return turns
    .filter(t => t.filedCaseId
      // A reply is copied to the case only with the whole message (fileTurns).
      ? onCase.has(t.id) && storedScope(t.filingScope, opened(t.text), t.documentIds)?.full === false
      // Talk from before the case was opened belongs to the account, not to this Interview.
      : !onCase.has(t.id) && t.createdAt > opening.createdAt)
    .flatMap(accountTurnMessages)
    .filter(m => !onCase.has(m.id))
    .map(m => ({ ...m, suggestions: visibleIntakeReplies(m.suggestions) }));
}

/** The client puts a message of theirs that was kept off this case, or the rest of one that was
 * partly added, on the case (#927). Their word settles it, so nothing is reviewed. The reply stays
 * in their account: it was written for them, not for the case. */
export async function addTurnToCase(scope: Scope, caseId: string, turnId: string) {
  await ClientCaseSvc.load(scope.workspace, caseId);
  await assertCaseFilingReviewed(caseId);
  const notFound = () => new HttpError("Message not found", 404);
  const found = await prisma.clientConversationTurn.findFirst({ where: { id: turnId, conversation: { caseId, ...owner(scope) } }, select: { conversationId: true } });
  if (!found) throw notFound();
  // An answer being written reads the case as it was, and would be thrown away.
  if (await IntakeChatRepo.hasPendingTurn(caseId)) throw new HttpError("An answer is still being written. Try again once it's done.", 409, "TURN_IN_PROGRESS");
  const ids = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ClientConversation" WHERE id = ${found.conversationId} FOR UPDATE`;
    const active = await ownConversation(scope, found.conversationId, tx);
    const turn = await tx.clientConversationTurn.findUniqueOrThrow({ where: { id: turnId } });
    if (active.caseId !== caseId || turn.filedCaseId && turn.filedCaseId !== caseId) throw notFound();
    const text = opened(turn.text);
    const before = storedScope(turn.filingScope, text, turn.documentIds);
    // Deleted from the case since: the Interview doesn't show it any more.
    if (turn.filedCaseId && !await tx.intakeMessage.count({ where: { id: turnId, caseId } })) throw notFound();
    if (turn.filedCaseId && (!before || before.full || before.added)) return null;
    // A file they have deleted since, or moved to another case, doesn't come with it.
    const documentIds = (await tx.document.findMany({ where: { id: { in: turn.documentIds }, ...owner(scope), status: "ACTIVE",
      OR: [{ caseId }, { caseId: null, conversationUpload: { conversationId: turn.conversationId } }] }, select: { id: true } })).map(d => d.id);
    if (!text && !documentIds.length) throw changed();
    // A pause covers what they say next, not this message, so it holds. Older turns don't store it.
    let paused = before?.paused;
    if (paused === undefined) {
      paused = false;
      for (const t of await tx.clientConversationTurn.findMany({ where: { conversationId: turn.conversationId, createdAt: { lte: turn.createdAt } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }] })) {
        const said = opened(t.text);
        paused = storedScope(t.filingScope, said, t.documentIds)?.paused ?? filingPassage(said, [], paused).record.paused;
        if (t.id === turnId) break;
      }
    }
    const filingScope: FilingScope = { version: 1, ranges: text ? [[0, text.length]] : [], documentIds, paused, full: false, added: true };
    await tx.clientConversation.update({ where: { id: turn.conversationId }, data: { revision: { increment: 1 } } });
    const whole = await tx.clientConversationTurn.update({ where: { id: turnId }, data: { filingScope } });
    if (turn.filedCaseId) await tx.document.updateMany({ where: { id: { in: documentIds }, caseId: null }, data: { caseId } });
    else await fileTurns(tx, scope, caseId, [whole], false);
    await tx.intakeMessage.update({ where: { id: turnId }, data: { content: sealIntakeMessageContent(text), documentIds, audioKey: turn.accountAudioKey } });
    return documentIds;
  });
  if (ids) await afterFiling(scope, caseId, ids);
  return { messageId: turnId };
}

export async function chooseConversationCase(
  scope: Scope,
  id: string,
  turnId: string,
  destination: Destination,
  selected?: string,
  viewCaseId?: string,
) {
  const row = await ownConversation(scope, id);
  if (viewCaseId && row.caseId !== viewCaseId) throw missing();
  if (destination === "existing" && selected) await ClientCaseSvc.load(scope.workspace, selected);
  const pending = await prisma.clientConversationTurn.findFirst({ where: { id: turnId, conversationId: id } });
  if (!pending) throw missing();
  const before = opened(pending.text);
  let priorApproval = storedScope(pending.filingScope, before, pending.documentIds);
  if (!priorApproval && pending.filing === "pending" && destination !== "unfiled") {
    const legacy = filingPassage(before, []);
    const assessment = await assessConversation(scope, row.caseId, {
      latest: { text: before, documentIds: [] }, hasCase: !!row.caseId, availableDocuments: [], history: [], evidence: "",
    }, legacy.text, { reply: "", draft: null, suggestions: [] }, []);
    priorApproval = reviewedFilingPassage(before, legacy, assessment?.filing).record;
    // An older turn carries neither per-attachment nor assistant-reply approvals.
    priorApproval.full = false;
  }
  const result = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "ClientConversation" WHERE id = ${id} FOR UPDATE`;
    const active = await ownConversation(scope, id, tx);
    const turn = await tx.clientConversationTurn.findFirst({ where: { id: turnId, conversationId: id } });
    if (!turn) throw missing();
    if (turn.filing !== "pending") {
      if (
        (turn.filing === "declined" && destination === "unfiled") ||
        (turn.filedCaseId &&
          ((destination === "current" && turn.filedCaseId === active.caseId) ||
            (destination === "existing" && turn.filedCaseId === selected) ||
            (destination === "new" && turn.filing === "filed-new")))
      )
        return null;
      throw changed();
    }
    await tx.clientConversation.update({ where: { id }, data: { revision: { increment: 1 } } });
    if (destination === "unfiled") {
      const kept = storedScope(turn.filingScope, opened(turn.text), turn.documentIds);
      await tx.clientConversationTurn.update({ where: { id: turnId }, data: { filing: "declined", ...(kept && { filingScope: { ...kept, withheld: true } }) } });
      return null;
    }
    const original = opened(turn.text);
    const approval = storedScope(turn.filingScope, original, turn.documentIds) ?? (original === before ? priorApproval : null);
    if (!approval) throw changed();
    const passage = filedContent(original, approval);
    if (!passage && !approval.documentIds.length) throw changed();
    const target =
      destination === "new"
        ? (await newCase(scope, tx, storyTitle(passage))).id
        : destination === "current"
          ? active.caseId
          : selected;
    if (!target) throw changed();
    const targetCase = await tx.case.findFirst({ where: { id: target, ...owner(scope), status: "ACTIVE", clientPurgeAt: null },
      select: { caseName: true, clientConversation: { select: { id: true } } } });
    if (!targetCase) throw changed();
    if (!active.caseId && !targetCase.clientConversation) {
      await tx.clientConversation.update({ where: { id }, data: { caseId: target, title: sealIntakeField(targetCase.caseName, titleLabel, true) } });
    }
    // An answer composed using the original case may quote private evidence from that case.
    const safeTurn = await tx.clientConversationTurn.update({ where: { id: turn.id }, data: { filingScope: approval } });
    // Until the owner chose a destination the original answer was an account response.
    const ids = await fileTurns(tx, scope, target, [safeTurn], false);
    if (destination === "new")
      await tx.clientConversationTurn.update({ where: { id: turnId }, data: { filing: "filed-new" } });
    return { target, ids };
  });
  if (result) await afterFiling(scope, result.target, result.ids);
  return conversationState(scope, id, viewCaseId);
}

export async function editConversationDraft(scope: Scope, id: string, messageId: string, draft: string, viewCaseId?: string) {
  const row = await ownConversation(scope, id);
  if (viewCaseId && row.caseId !== viewCaseId) throw missing();
  if (viewCaseId) await assertCaseFilingReviewed(viewCaseId);
  await prisma.$transaction(async (tx) => {
    await tx.clientConversation.update({ where: { id }, data: { revision: { increment: 1 } } });
    const changed = await tx.clientConversationTurn.updateMany({
      where: { conversationId: id, replyId: messageId, draft: { not: null },
        ...(viewCaseId && { filedCaseId: viewCaseId, filedDraft: { not: null } }) },
      data: { draft: sealIntakeField(redact(scope, draft), draftLabel, true),
        ...(viewCaseId && { filedDraft: sealIntakeField(redact(scope, draft), draftLabel, true) }) },
    });
    if (!changed.count) throw missing();
  });
  return conversationState(scope, id, viewCaseId);
}
