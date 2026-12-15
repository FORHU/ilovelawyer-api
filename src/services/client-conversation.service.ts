import { randomUUID } from "crypto";
import { Prisma, type ClientConversationTurn } from "@prisma/client";
import prisma from "../lib/prisma";
import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientBillingSvc from "./client-billing.service";
import ClientIntakeSvc from "./client-intake.service";
import GraphifyEventsSvc from "./graphify-events.service";
import IntakeChatRepo from "../repositories/intake-chat.repository";
import { openIntakeMessage, sealIntakeMessageContent, sealIntakeSuggestions } from "../utils/intake-message-content";
import { openIntakeField, sealIntakeField } from "../utils/intake-field-crypto";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { chooseFiling, readConversationProposal } from "../utils/client-conversation-turn";
import { intakeFacts, storyTitle } from "../utils/client-intake-extract";
import { OTHER_CASE_AREA } from "../constants/case-area.constants";
import { defaultCaseLanguage } from "../utils/case-analysis-language";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import { conversationEvidence } from "./intake-case-map.service";
import {
  correctionClarification,
  fileConversationEdits,
  independentConversationAnswer,
  reviewConversationEdits,
  sealConversationEdits,
} from "./client-conversation-corrections.service";
import HttpError from "../utils/http-error";

type Scope = { workspace: ClientWorkspace; userId: string };
type Destination = "current" | "new" | "unfiled" | "existing";
type TurnInput = { id: string; text?: string; documentIds?: string[]; language?: string };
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
      text: answer.content,
      documentIds: [],
      suggestions: answer.suggestions,
      draft: openIntakeField(turn.draft, draftLabel),
      filingPending: false,
      createdAt: new Date(turn.createdAt.getTime() + 1),
    },
  ];
}

export async function conversationState(scope: Scope, id: string) {
  const row = await ownConversation(scope, id);
  const caseId = row.caseId;
  const [turns, legacy, docs] = await Promise.all([
    prisma.clientConversationTurn.findMany({
      where: { conversationId: id },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    }),
    caseId ? IntakeChatRepo.listByCase(caseId) : [],
    prisma.document.findMany({
      where: {
        ...owner(scope),
        status: "ACTIVE",
        OR: [{ conversationUpload: { conversationId: id } }, ...(caseId ? [{ caseId }] : [])],
      },
      select: docFields,
      orderBy: { createdAt: "asc" },
    }),
  ]);
  const recorded = turns.flatMap(turnMessages);
  const visible = new Set(recorded.map((m) => m.id));
  const messages = [
    ...recorded,
    ...legacy
      .filter((m) => (m.role === "user" || m.role === "assistant") && !visible.has(m.id))
      .map((m) => ({
        id: m.id,
        role: m.role,
        text: m.content,
        documentIds: m.documentIds,
        suggestions: m.suggestions,
        draft: null,
        filingPending: false,
        createdAt: m.createdAt,
      })),
  ].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  return {
    id,
    caseId,
    title: openIntakeField(row.title, titleLabel),
    updatedAt: row.updatedAt,
    revision: row.revision,
    messages,
    documents: docs,
  };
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
  return { conversations: rows.map((r) => ({ ...r, title: openIntakeField(r.title, titleLabel) })) };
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
  return conversationState(scope, row.id);
}

async function newCase(scope: Scope, tx: Db, title: string) {
  // This route runs only in a client-owned personal workspace. Preserve its normal case defaults.
  const [{ case: pricing }, creator] = await Promise.all([
    ClientBillingSvc.pricing(scope.userId),
    tx.user.findUniqueOrThrow({ where: { id: scope.userId }, select: { name: true, username: true } }),
  ]);
  return tx.case.create({
    data: {
      ...owner(scope),
      caseName: title,
      createdByName: creator.name || creator.username,
      caseAreas: [OTHER_CASE_AREA],
      clientCaseAreas: [OTHER_CASE_AREA],
      clientCredits: pricing.credits,
      language: defaultCaseLanguage(scope.workspace.tenantCode),
    },
    select: { id: true },
  });
}

async function fileTurns(tx: Db, scope: Scope, caseId: string, turns: ClientConversationTurn[], includeReplies = true) {
  const ids = [...new Set(turns.flatMap((t) => t.documentIds))];
  if (ids.length) {
    const count = await tx.document.updateMany({
      where: { id: { in: ids }, ...owner(scope), status: "ACTIVE", OR: [{ caseId: null }, { caseId }] },
      data: { caseId },
    });
    if (count.count !== ids.length) throw changed();
  }
  for (const t of turns) {
    await tx.intakeMessage.createMany({
      data: [
        {
          id: t.id,
          caseId,
          userId: scope.userId,
          role: "user",
          content: t.text,
          documentIds: t.documentIds,
          createdAt: t.createdAt,
          replyStatus: "DONE",
        },
        ...(includeReplies
          ? [
              {
                id: t.replyId,
                caseId,
                role: "assistant" as const,
                content: t.reply,
                suggestions: t.suggestions,
                parentMessageId: t.id,
                createdAt: new Date(t.createdAt.getTime() + 1),
              },
            ]
          : []),
      ],
    });
    await fileConversationEdits(tx, scope, caseId, t.id, t.corrections);
    await tx.clientConversationTurn.update({ where: { id: t.id }, data: { filedCaseId: caseId, filing: "filed" } });
  }
  return ids;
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

export async function sendConversationTurn(scope: Scope, id: string, input: TurnInput) {
  const state = await conversationState(scope, id);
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
    return state;
  }
  const ownedDocuments = state.documents.filter((d) => d.caseId === null || d.caseId === state.caseId);
  if (docIds.some((id) => !ownedDocuments.some((d) => d.id === id)))
    throw new HttpError("Attachment is unavailable in this conversation.", 404);
  const turns = await prisma.clientConversationTurn.findMany({
    where: { conversationId: id },
    select: { id: true, replyId: true, filedCaseId: true, filing: true, documentIds: true },
  });
  const excludedTurns = turns.filter((t) =>
    t.filedCaseId ? t.filedCaseId !== state.caseId : state.caseId && t.filing === "declined",
  );
  const excluded = new Set(excludedTurns.flatMap((t) => [t.id, t.replyId]));
  const excludedDocs = new Set(excludedTurns.flatMap((t) => t.documentIds));
  const available = ownedDocuments.filter((d) => d.caseId !== null || !excludedDocs.has(d.id) || docIds.includes(d.id));
  const history = state.messages
    .filter((m) => !excluded.has(m.id))
    .slice(-80)
    .map((m) => ({ id: m.id, role: m.role, text: m.text, draft: m.draft, documentIds: m.documentIds }));
  const known = state.caseId ? intakeFacts(await ClientIntakeSvc.get(scope.workspace, state.caseId)) : undefined;
  const evidence = await conversationEvidence(state.caseId, available, text, docIds, {
    ...owner(scope),
    conversationId: id,
  });
  const context = {
    site: scope.workspace.tenantCode,
    language: input.language,
    caseTitle: state.caseId ? state.title : null,
    hasCase: !!state.caseId,
    known,
    history,
    availableDocuments: available.map((d) => ({ id: d.id, name: d.name, status: d.ragStatus })),
    evidence,
    latest: { text, documentIds: docIds },
  };
  const raw = await callChatWonderRest(
    "[intake conversation] " + JSON.stringify(context),
    await getChatWonderSessionId(),
    undefined,
    scope.workspace.tenantCode,
    {
      audience: "clients",
      replyLanguage: input.language,
      usage: { feature: "clientIntakeConversation", userId: scope.userId, caseId: state.caseId },
    },
  );
  const proposal = readConversationProposal(String(raw.response ?? raw.intermediate_response ?? ""));
  const accepted = await reviewConversationEdits(scope, state.caseId, text, proposal.edits);
  const corrections = sealConversationEdits(accepted);
  if (accepted.length < proposal.edits.length) {
    const answer = await independentConversationAnswer(
      scope,
      state.caseId,
      text,
      proposal.reply,
      accepted,
      evidence,
      context.availableDocuments,
      input.language,
    );
    const clarification = correctionClarification(scope, text, input.language, accepted);
    proposal.reply = [answer, clarification].filter(Boolean).join("\n\n");
    proposal.suggestions = [];
  }
  const filing = chooseFiling(state.caseId, proposal.connection);
  const title = storyTitle(
    text ||
      docIds
        .map((id) => available.find((d) => d.id === id)?.name)
        .filter(Boolean)
        .join(", "),
  );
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
    const turn = await tx.clientConversationTurn.create({
      data: {
        id: input.id,
        conversationId: id,
        replyId: randomUUID(),
        text: sealIntakeMessageContent(text),
        reply: sealIntakeMessageContent(redact(scope, proposal.reply)),
        suggestions: sealIntakeSuggestions(proposal.suggestions.map((s) => redact(scope, s))),
        draft: proposal.draft ? sealIntakeField(redact(scope, proposal.draft), draftLabel, true) : null,
        documentIds: docIds,
        filing,
        corrections,
      },
    });
    const target = filing === "new" ? (await newCase(scope, tx, title)).id : filing === "current" ? state.caseId : null;
    if (filing === "new" || !state.title)
      await tx.clientConversation.update({
        where: { id },
        data: { title: sealIntakeField(title, titleLabel, true), ...(filing === "new" && { caseId: target }) },
      });
    if (!target) return null;
    const related =
      filing === "new" && proposal.relatedTurnIds.length
        ? await tx.clientConversationTurn.findMany({
            where: { conversationId: id, id: { in: proposal.relatedTurnIds }, filing: "candidate", filedCaseId: null },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })
        : [];
    const priorFiles = await fileTurns(tx, scope, target, related, false);
    return { target, ids: [...priorFiles, ...(await fileTurns(tx, scope, target, [turn]))] };
  });
  if (result) await afterFiling(scope, result.target, result.ids);
  return conversationState(scope, id);
}

export async function chooseConversationCase(
  scope: Scope,
  id: string,
  turnId: string,
  destination: Destination,
  selected?: string,
) {
  const row = await ownConversation(scope, id);
  if (destination === "existing" && selected) await ClientCaseSvc.load(scope.workspace, selected);
  const result = await prisma.$transaction(async (tx) => {
    await tx.clientConversation.update({ where: { id }, data: { revision: { increment: 1 } } });
    const turn = await tx.clientConversationTurn.findFirst({ where: { id: turnId, conversationId: id } });
    if (!turn) throw missing();
    if (turn.filing !== "pending") {
      if (
        (turn.filing === "declined" && destination === "unfiled") ||
        (turn.filedCaseId &&
          ((destination === "current" && turn.filedCaseId === row.caseId) ||
            (destination === "existing" && turn.filedCaseId === selected) ||
            (destination === "new" && turn.filing === "filed-new")))
      )
        return null;
      throw changed();
    }
    if (destination === "unfiled") {
      await tx.clientConversationTurn.update({ where: { id: turnId }, data: { filing: "declined" } });
      return null;
    }
    const target =
      destination === "new"
        ? (await newCase(scope, tx, storyTitle(opened(turn.text)))).id
        : destination === "current"
          ? row.caseId
          : selected;
    if (!target) throw changed();
    // An answer composed using the original case may quote private evidence from that case.
    const ids = await fileTurns(tx, scope, target, [turn], target === row.caseId);
    if (destination === "new")
      await tx.clientConversationTurn.update({ where: { id: turnId }, data: { filing: "filed-new" } });
    return { target, ids };
  });
  if (result) await afterFiling(scope, result.target, result.ids);
  return conversationState(scope, id);
}

export async function editConversationDraft(scope: Scope, id: string, messageId: string, draft: string) {
  await ownConversation(scope, id);
  await prisma.$transaction(async (tx) => {
    await tx.clientConversation.update({ where: { id }, data: { revision: { increment: 1 } } });
    const changed = await tx.clientConversationTurn.updateMany({
      where: { conversationId: id, replyId: messageId, draft: { not: null } },
      data: { draft: sealIntakeField(redact(scope, draft), draftLabel, true) },
    });
    if (!changed.count) throw missing();
  });
  return conversationState(scope, id);
}
