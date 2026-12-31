import { runAsChatEdit } from "../lib/request-context";
import MessageProposedEditRepo from "../repositories/message-proposed-edit.repository";
import ChatRepo from "../repositories/chat.repository";
import CaseRepo from "../repositories/case.repository";
import HttpError from "../utils/http-error";
import prisma from "../lib/prisma";
import { Prisma } from "@prisma/client";
import SecurityAuditSvc from "./security-audit.service";
import RemovalSnapshotSvc from "./removal-snapshot.service";
import ManualEditLog from "./manual-edit-log.service";
import CaseAccess from "../utils/case-access";
import logger from "../utils/logger";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import { krCaseAnalysisLanguage } from "../utils/case-analysis-language";
import type { TenantCode } from "../types/tenant-code";
import {
  EDIT_CATALOG_VALUE_MAX_CHARS,
  EDIT_INTENT_THRESHOLD,
  editIntentProbability,
  looksLikeEditRequest,
  parseTerminalEditReply,
  rankCatalogRows,
  rowHaystack,
  terminalEditInstruction,
  type EditCatalogEntry,
  type TerminalEditReply,
} from "../utils/terminal-edit-intent";
import {
  TERMINAL_EDIT_ADAPTERS,
  adapterActions,
  editFields,
  sameEditValue,
  terminalEditAdapter,
  toEditValue,
  type EditField,
  type TerminalEditAdapter,
} from "./terminal-edit-adapters";
import type {
  EditValue,
  ProposedEdit,
  ProposedEditChange,
  ProposedEditStatus,
  ProposedEditView,
} from "../types/proposed-edit";

type Row = { id: string } & Record<string, unknown>;

/** The pane items the extractor may name, by the ref it was shown ("witness:2"). */
export type CatalogItems = Map<string, { adapter: TerminalEditAdapter; row: Row }>;

/** What reading one chat message for a Terminal edit came to. */
export type ProposeOutcome = { kind: "none" } | { kind: "ambiguous" } | { kind: "proposed"; proposal: ProposedEdit };

const TEXT_MAX_CHARS = 2000;
/** Cap on reading a message for an edit, start to finish. The read runs beside the reply's own
 * generation, which takes far longer, and only the saved reply waits for it. */
export const PROPOSE_TIMEOUT_MS = 90_000;
/** How long the reply waits for the read before it starts generating. A read done by then tells
 * the reply exactly what the card offers; a slower one still lands its card when the reply is saved. */
export const PROPOSE_HEAD_START_MS = 8000;

/** What the reply is told while the read is still running. */
export type EarlyProposeOutcome = ProposeOutcome | { kind: "pending" };

const msFromEnv = (name: string, fallback: number) => {
  const ms = Number(process.env[name]);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
};
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A value the extractor gave for `field`, as the pane stores it — or undefined when it isn't one
 * the field takes. Enum options match case-blind and come back as the option itself. */
export function coerceEditValue(field: EditField, value: EditValue): EditValue | undefined {
  if (value === null) return field.nullable ? null : field.kind === "text" ? "" : undefined;
  switch (field.kind) {
    case "enum": {
      const said = String(value).trim().toLowerCase();
      const option = field.options?.find((o) => o.toLowerCase() === said.replace(/\s+/g, "_"));
      // A reply that gave the shown form ("Medium priority") in place of the option it stands for.
      // An exact shown form wins over one that only matches before its brackets ("Open" for a minor
      // weakness), so "High priority" is MAJOR, not FATAL's "High priority (fatal)".
      if (option) return option;
      const shown = Object.entries(field.shownAs ?? {}).map(([o, words]) => [o, words.toLowerCase()] as const);
      return (shown.find(([, w]) => w === said) ?? shown.find(([, w]) => w.split(" (")[0] === said))?.[0];
    }
    case "number": {
      const n = typeof value === "number" ? value : typeof value === "string" ? Number(value.replace(/[,\s]/g, "")) : NaN;
      return Number.isFinite(n) ? n : undefined;
    }
    case "date": {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
      return Number.isNaN(new Date(`${value}T00:00:00Z`).getTime()) ? undefined : value;
    }
    case "boolean":
      if (typeof value === "boolean") return value;
      if (value === "true" || value === "false") return value === "true";
      return undefined;
    default:
      return typeof value === "string" ? cut(value.trim(), TEXT_MAX_CHARS) : typeof value === "number" ? String(value) : undefined;
  }
}

/** The body a pane service gets for these values: an empty text field is "" where the schema
 * takes no null, the way the pane's own form sends it. */
function bodyFrom(fields: EditField[], values: Record<string, EditValue>): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(values)) {
    const field = fields.find((f) => f.name === name);
    body[name] = value === null && field && !field.nullable && field.kind === "text" ? "" : value;
  }
  return body;
}

function validated(adapter: TerminalEditAdapter, mode: "create" | "update", body: Record<string, unknown>) {
  const schema = mode === "create" ? adapter.createSchema : adapter.updateSchema;
  if (!schema) return null;
  const { error, value } = schema.validate(body);
  return error ? null : (value as Record<string, unknown>);
}

/** An edit's body with the fields the pane's update always takes filled in from the item as it
 * is — a contradiction's status goes with every change to its note, as the pane sends it. */
function withRequired(adapter: TerminalEditAdapter, row: Row, body: Record<string, unknown>): Record<string, unknown> {
  const keys = (adapter.updateSchema.describe().keys ?? {}) as Record<string, { flags?: { presence?: string } }>;
  const out = { ...body };
  for (const [key, d] of Object.entries(keys)) {
    if (d.flags?.presence === "required" && !(key in out) && row[key] !== undefined && row[key] !== null) out[key] = toEditValue(row[key]);
  }
  return out;
}

/** The body Apply or Undo sends to set `values` on `row`. */
const updateBody = (adapter: TerminalEditAdapter, row: Row, values: Record<string, EditValue>) =>
  validated(adapter, "update", withRequired(adapter, row, bodyFrom(editFields(adapter, "update"), values)));

const titleOf = (adapter: TerminalEditAdapter, row: Row) =>
  String((adapter.title ? adapter.title(row) : row[adapter.titleField]) ?? "").trim() || `Untitled ${adapter.noun}`;

/** Through JSON, as a proposal stores it, so values read back the way they were saved. */
const asJson = (v: unknown): unknown => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
const sameJson = (a: unknown, b: unknown) => JSON.stringify(asJson(a)) === JSON.stringify(asJson(b));

/** The item's row as stored, for noting what a pane write changes on it besides the edit. */
async function storedRow(adapter: TerminalEditAdapter, caseId: string, id: string): Promise<Record<string, unknown> | null> {
  if (!adapter.model) return null;
  const where = adapter.rowWhere ? adapter.rowWhere(caseId, id) : { id };
  const delegate = (prisma as unknown as Record<string, { findFirst(a: unknown): Promise<Record<string, unknown> | null> }>)[
    adapter.model.charAt(0).toLowerCase() + adapter.model.slice(1)
  ];
  return delegate.findFirst({ where });
}

/** What Apply's write changed on the row other than the edit's own fields and its timestamp. */
function sideEffectsOf(before: Record<string, unknown> | null, after: Record<string, unknown> | null, fields: string[]) {
  if (!before || !after) return null;
  const changed = Object.keys(after)
    .filter((k) => k !== "updatedAt" && !fields.includes(k) && !sameJson(before[k], after[k]))
    .map((field) => ({ field, before: asJson(before[field]), after: asJson(after[field]) }));
  return changed.length ? changed : null;
}

/** A model's columns and their types, from the Prisma schema. */
function modelFields(model: string): Map<string, string> {
  const m = Prisma.dmmf.datamodel.models.find((x) => x.name === model);
  return new Map((m?.fields ?? []).filter((f) => f.kind === "scalar" || f.kind === "enum").map((f) => [f.name, f.type]));
}

const revisionOf = (write: unknown): number | null =>
  write && typeof write === "object" && typeof (write as { revision?: unknown }).revision === "number" ? (write as { revision: number }).revision : null;

/**
 * Terminal edits proposed from the case chat (Phases 3–4 of the chat ↔ Terminal wiring): reading a
 * message for one, keeping it on the reply as a card, and Apply / Dismiss / Undo. Every write goes
 * through the pane's own service via its adapter, inside runAsChatEdit, so it is checked like a
 * hand edit and its change-log row is tagged with the reply that proposed it.
 */
export default class ChatTerminalEditSvc {
  /** Names of the documents rows came from, by id. A failed lookup only leaves the names out. */
  static async documentNames(ids: string[]): Promise<Map<string, string>> {
    if (!ids.length) return new Map();
    try {
      const docs = await prisma.document.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
      return new Map(docs.map((d) => [d.id, d.name]));
    } catch (err) {
      logger.warn("Chat Terminal edit: document names unavailable", { err });
      return new Map();
    }
  }

  /**
   * Every editable pane and its items, as the extractor is shown them, with refs back to rows. The
   * items listed are the ones the message names first (amounts, dates, names, the source document),
   * then the rest, within EDIT_CATALOG_MAX_ITEMS per pane and EDIT_CATALOG_MAX_TOTAL_ITEMS in all —
   * so the item a correction is about is listed even on a busy timeline.
   */
  static async catalog(caseId: string, message = ""): Promise<{ entries: EditCatalogEntry[]; items: CatalogItems }> {
    const items: CatalogItems = new Map();
    const lists = await Promise.all(TERMINAL_EDIT_ADAPTERS.map((a) => a.list(caseId).catch(() => [] as Row[])));
    const docIds = [...new Set(lists.flat().flatMap((row) => (typeof row.documentId === "string" ? [row.documentId] : [])))];
    const docNames = await ChatTerminalEditSvc.documentNames(docIds);
    const describe = (fields: EditField[]) =>
      fields.map((f) => ({ name: f.name, type: f.kind, ...(f.options && { options: f.options }), ...(f.shownAs && { shownAs: f.shownAs }) }));
    const shown = TERMINAL_EDIT_ADAPTERS.map((adapter, i) => {
      const update = editFields(adapter, "update");
      return lists[i].map((row) => {
        const values: Record<string, EditValue> = {};
        for (const f of update) {
          const v = toEditValue(row[f.name]);
          if (v === null || v === "") continue;
          values[f.name] = v;
        }
        const within = adapter.within?.(row) ?? null;
        const source = typeof row.documentId === "string" ? (docNames.get(row.documentId) ?? null) : null;
        // An item whose name isn't one of its editable fields (a contradiction, a decision, the
        // document an evidence rating is for) is listed with its name, or nothing would say which it is.
        const title = titleOf(adapter, row);
        const label = values[adapter.titleField] === undefined ? title : null;
        return { values, label, within, source, hay: rowHaystack([title, ...Object.values(values), within, source]) };
      });
    });
    const { picked } = rankCatalogRows(
      message,
      shown.map((rows) => rows.map((r) => r.hay)),
    );
    const entries = TERMINAL_EDIT_ADAPTERS.map((adapter, i): EditCatalogEntry => {
      const update = editFields(adapter, "update");
      const create = editFields(adapter, "create");
      const listed = picked[i].map((index, n) => {
        const ref = `${adapter.key}:${n + 1}`;
        items.set(ref, { adapter, row: lists[i][index] });
        const { values, label, within, source } = shown[i][index];
        const cutValues = Object.fromEntries(
          Object.entries(values).map(([k, v]) => [k, typeof v === "string" ? cut(v, EDIT_CATALOG_VALUE_MAX_CHARS) : v]),
        ) as Record<string, EditValue>;
        return {
          ref,
          ...(label && { label: cut(label, EDIT_CATALOG_VALUE_MAX_CHARS) }),
          ...(within && { in: cut(within, EDIT_CATALOG_VALUE_MAX_CHARS) }),
          ...(source && { source: cut(source, EDIT_CATALOG_VALUE_MAX_CHARS) }),
          values: cutValues,
        };
      });
      const sameFields = create.length === update.length && create.every((f, k) => f.name === update[k].name);
      return {
        target: adapter.key,
        pane: adapter.paneTitle,
        item: adapter.noun,
        fields: describe(update),
        ...(create.length && !sameFields && { addFields: describe(create) }),
        actions: adapterActions(adapter),
        ...(adapter.parent && { addTo: adapter.parent }),
        items: listed,
      };
    });
    return { entries, items };
  }

  /**
   * The extractor's candidate as a proposal, or null when it doesn't hold up: an unknown target or
   * ref, a field the pane doesn't let chat set, a value the field can't take, an edit that changes
   * nothing, or a body the pane's own schema rejects (a risk added with no severity). `from` comes
   * from the live row, never from the model.
   */
  static toProposal(reply: TerminalEditReply, items: CatalogItems): ProposedEdit | null {
    if (reply.kind !== "edit") return null;
    const adapter = terminalEditAdapter(reply.target);
    if (!adapter || !adapterActions(adapter).includes(reply.action)) return null;
    const base = { version: 1 as const, target: adapter.key, pane: adapter.pane, kind: adapter.kind, action: reply.action };

    if (reply.action === "added") {
      // An item that goes in another names that one by its ref.
      let parent: { id: string; label: string } | null = null;
      if (adapter.parent) {
        const found = reply.ref ? items.get(reply.ref) : undefined;
        if (!found || found.adapter.key !== adapter.parent) return null;
        parent = { id: found.row.id, label: titleOf(found.adapter, found.row) };
      }
      const fields = editFields(adapter, "create");
      const values: Record<string, EditValue> = {};
      for (const [name, raw] of Object.entries(reply.values)) {
        const field = fields.find((f) => f.name === name);
        const value = field ? coerceEditValue(field, raw) : undefined;
        if (value === undefined) return null;
        if (value !== null && value !== "") values[name] = value;
      }
      const title = values[adapter.titleField];
      if (typeof title !== "string" || !title.trim()) return null;
      if (!validated(adapter, "create", { ...adapter.createDefaults, ...bodyFrom(fields, values) })) return null;
      const changes = fields.filter((f) => f.name in values).map((f) => ({ field: f.name, from: null, to: values[f.name] }));
      return { ...base, itemId: null, label: title.trim(), changes, ...(parent && { parentId: parent.id, parentLabel: parent.label }) };
    }

    const found = reply.ref ? items.get(reply.ref) : undefined;
    if (!found || found.adapter.key !== adapter.key) return null;
    const { row } = found;
    if (reply.action === "removed") return { ...base, itemId: row.id, label: titleOf(adapter, row), changes: [] };

    const fields = editFields(adapter, "update");
    const changes: ProposedEditChange[] = [];
    for (const [name, raw] of Object.entries(reply.values)) {
      const field = fields.find((f) => f.name === name);
      const to = field ? coerceEditValue(field, raw) : undefined;
      if (to === undefined) return null;
      if (!sameEditValue(row[name], to)) changes.push({ field: name, from: toEditValue(row[name]), to });
    }
    if (!changes.length) return null;
    if (!updateBody(adapter, row, Object.fromEntries(changes.map((c) => [c.field, c.to])))) return null;
    return { ...base, itemId: row.id, label: titleOf(adapter, row), changes };
  }

  /** The cap on a whole read; CHAT_TERMINAL_EDIT_TIMEOUT_MS overrides it. */
  static proposeTimeoutMs(): number {
    return msFromEnv("CHAT_TERMINAL_EDIT_TIMEOUT_MS", PROPOSE_TIMEOUT_MS);
  }

  /** How long the reply waits for the read; CHAT_TERMINAL_EDIT_HEAD_START_MS overrides it. */
  static headStartMs(): number {
    return msFromEnv("CHAT_TERMINAL_EDIT_HEAD_START_MS", PROPOSE_HEAD_START_MS);
  }

  /** The read's outcome if it is done within the head start, else "pending": the reply starts
   * generating either way, and the card is saved with the reply once the read finishes. */
  static async headStart(read: Promise<ProposeOutcome>): Promise<EarlyProposeOutcome> {
    let timer: NodeJS.Timeout | undefined;
    const pending = new Promise<EarlyProposeOutcome>((resolve) => {
      timer = setTimeout(() => resolve({ kind: "pending" }), ChatTerminalEditSvc.headStartMs());
    });
    try {
      return await Promise.race([read, pending]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Reads one case chat message for a Terminal edit. Always on; a message Jev doesn't read as an
   * edit request costs that one call. Never throws — a failure is "none" —
   * and gives up as "none" after proposeTimeoutMs. The reply itself waits only headStart for it.
   */
  static async propose(input: {
    caseId: string;
    userId: string;
    message: string;
    tenantCode?: TenantCode;
    consultationId?: string;
  }): Promise<ProposeOutcome> {
    if (!input.message?.trim()) return { kind: "none" };
    const started = Date.now();
    const timeoutMs = ChatTerminalEditSvc.proposeTimeoutMs();
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<ProposeOutcome>((resolve) => {
      timer = setTimeout(() => {
        logger.warn("Chat Terminal edit read timed out, answering without it", {
          caseId: input.caseId,
          consultationId: input.consultationId,
          timeoutMs,
        });
        resolve({ kind: "none" });
      }, timeoutMs);
    });
    try {
      return await Promise.race([ChatTerminalEditSvc.read(input, started), timedOut]);
    } finally {
      clearTimeout(timer);
    }
  }

  private static async read(
    input: { caseId: string; userId: string; message: string; tenantCode?: TenantCode; consultationId?: string },
    started: number,
  ): Promise<ProposeOutcome> {
    try {
      // A client's own workspace case has no Terminal of the lawyer's to edit.
      if (await CaseRepo.isClientWorkspaceCase(input.caseId)) {
        logger.info("Chat Terminal edit skipped: a client's workspace case", { caseId: input.caseId, consultationId: input.consultationId });
        return { kind: "none" };
      }
      const probability = await editIntentProbability(input.message);
      // Jev decides, except that a message plainly worded as a change ("there is a correction",
      // "it was May 30, not May 3", "mark X as adverse") is read even when Jev failed or scored it
      // low: the extractor still answers "no edit" when there is none, and a miss costs the card.
      const worded = looksLikeEditRequest(input.message);
      const gate = probability !== null && probability >= EDIT_INTENT_THRESHOLD ? "jev" : worded ? "wording" : null;
      if (!gate) {
        logger.info(probability === null ? "Chat Terminal edit skipped: Jev failed" : "Chat Terminal edit skipped: not read as an edit request", {
          caseId: input.caseId,
          consultationId: input.consultationId,
          probability,
          threshold: EDIT_INTENT_THRESHOLD,
        });
        return { kind: "none" };
      }
      const { entries, items } = await ChatTerminalEditSvc.catalog(input.caseId, input.message);
      const data = JSON.stringify({ message: input.message, terminal: entries });
      // A KR case's new or changed values (an issue's wording, a timeline title) are written in the
      // case's language; without it the extractor answered in English on the Korean site.
      const language = input.tenantCode ? await krCaseAnalysisLanguage(input.caseId, input.tenantCode) : undefined;
      const reply = await callChatWonderRest(`${terminalEditInstruction()}\n${data}`, await getChatWonderSessionId(), undefined, input.tenantCode, {
        usage: { feature: "terminalEditExtract", userId: input.userId, caseId: input.caseId, consultationId: input.consultationId },
        ...(language ? { replyLanguage: language, analysisLanguage: language } : {}),
      });
      const parsed = parseTerminalEditReply(String(reply.response ?? reply.intermediate_response ?? ""));
      const proposal = ChatTerminalEditSvc.toProposal(parsed, items);
      logger.info("Chat Terminal edit read", {
        caseId: input.caseId,
        consultationId: input.consultationId,
        probability,
        gate,
        listed: items.size,
        promptChars: data.length,
        reply: parsed.kind,
        target: parsed.kind === "edit" ? parsed.target : null,
        ref: parsed.kind === "edit" ? parsed.ref : null,
        proposed: Boolean(proposal),
        elapsedMs: Date.now() - started,
      });
      if (proposal) return { kind: "proposed", proposal };
      return parsed.kind === "none" ? { kind: "none" } : { kind: "ambiguous" };
    } catch (err) {
      logger.warn("Chat Terminal edit read failed, answering without it", { err, caseId: input.caseId, consultationId: input.consultationId });
      return { kind: "none" };
    }
  }

  /** The proposal in one line, as the reply is told about it. */
  static describe(p: ProposedEdit): string {
    const adapter = terminalEditAdapter(p.target);
    const where = adapter?.paneTitle ?? p.pane;
    const noun = adapter?.noun ?? p.kind;
    // An option the pane shows another way is given both ways, so the reply can use the pane's words.
    const shownAs = (field: string, v: EditValue) => (typeof v === "string" ? adapter?.shownAs?.[field]?.[v] : undefined);
    const show = (field: string, v: EditValue) => {
      if (v === null || v === "") return "(empty)";
      const shown = shownAs(field, v);
      return shown ? `${v} (${shown})` : String(v);
    };
    if (p.action === "removed") return `${where}: remove the ${noun} "${p.label}"`;
    if (p.action === "added") return `${where}: add the ${noun} "${p.label}" (${p.changes.map((c) => `${c.field}: ${show(c.field, c.to)}`).join("; ")})`;
    return `${where}: change the ${noun} "${p.label}" (${p.changes.map((c) => `${c.field}: ${show(c.field, c.from)} → ${show(c.field, c.to)}`).join("; ")})`;
  }

  /** What the reply is told, so it neither claims the edit is done nor ignores the request. */
  static contextFor(outcome: EarlyProposeOutcome): string {
    if (outcome.kind === "pending") {
      return [
        "[TERMINAL EDIT POSSIBLE — the message may ask to change an item on the case's Legal Terminal. If it does, a card under your reply will offer that change for the lawyer to apply.]",
        "Nothing on the Terminal has changed. Do not say that anything was updated or corrected there; if the message asks for a change, say it is offered for them to apply.",
      ].join("\n");
    }
    if (outcome.kind === "proposed") {
      return [
        `[TERMINAL EDIT PROPOSED — a card under your reply offers this change: ${ChatTerminalEditSvc.describe(outcome.proposal)}.]`,
        "Nothing has changed yet: it applies only when the lawyer presses Apply on the card, and they can undo it there.",
        "Say in one sentence what the card will change, without claiming it is done, then answer anything else the message asks.",
      ].join("\n");
    }
    if (outcome.kind === "ambiguous") {
      return [
        "[TERMINAL EDIT UNCLEAR — the message seems to ask for a change to the case's Terminal, but which item, pane or value was not clear enough to offer it.]",
        "Ask one short question that pins it down. Do not claim to have changed anything.",
      ].join("\n");
    }
    // No card is coming, so nothing this reply says can change the Terminal. Without this line the
    // reply could answer "Updated the issue priority" while the pane stayed as it was.
    return [
      "[NO TERMINAL EDIT — this chat cannot change the case's Legal Terminal, and no change is offered on this turn.]",
      "Do not say that anything on the Terminal was added, updated, corrected or removed. If the message asks for such a change, say it was not made and that the lawyer can make it on the pane or ask again naming the item and the new value.",
    ].join("\n");
  }

  static async save(messageId: string, caseId: string, proposal: ProposedEdit) {
    return MessageProposedEditRepo.create(messageId, caseId, proposal);
  }

  /** The proposal on `messageId`, after checking it is a reply in this case chat. The caller has
   * already checked the user may write to the consultation (ChatSvc.assertConsultationWritable). */
  private static async load(consultation: { id: string; caseId: string | null }, messageId: string) {
    const [message, row] = await Promise.all([ChatRepo.findMessageById(messageId), MessageProposedEditRepo.findByMessage(messageId)]);
    if (!message || message.consultationId !== consultation.id || !row) throw new HttpError("Proposed edit not found", 404);
    // Only a chat on the case itself may change it — never one that just mentions the case.
    if (!consultation.caseId || consultation.caseId !== row.caseId) throw new HttpError("Proposed edit not found", 404);
    const adapter = terminalEditAdapter((row.payload as unknown as ProposedEdit).target);
    if (!adapter || !adapterActions(adapter).includes((row.payload as unknown as ProposedEdit).action)) {
      throw new HttpError("This kind of edit can no longer be applied from chat", 409);
    }
    return { caseId: row.caseId, status: row.status as ProposedEditStatus, proposal: row.payload as unknown as ProposedEdit, adapter };
  }

  /** Claims the row for `from → busy`, runs `work`, and settles at `done` — or puts the status back
   * if `work` throws, so the card can be tried again. */
  private static async transition(
    messageId: string,
    from: ProposedEditStatus,
    busy: ProposedEditStatus,
    done: ProposedEditStatus,
    work: () => Promise<ProposedEdit>,
  ): Promise<ProposedEditView> {
    if (!(await MessageProposedEditRepo.claim(messageId, from, busy))) {
      throw new HttpError("This edit has already been handled — refresh to see where it stands", 409);
    }
    let next: ProposedEdit;
    try {
      next = await runAsChatEdit(messageId, work);
    } catch (err) {
      await MessageProposedEditRepo.claim(messageId, busy, from).catch(() => false);
      throw err;
    }
    await MessageProposedEditRepo.settle(messageId, done, next);
    return { ...next, status: done };
  }

  static async apply(consultation: { id: string; caseId: string | null }, userId: string, messageId: string): Promise<ProposedEditView> {
    const { caseId, proposal, adapter } = await ChatTerminalEditSvc.load(consultation, messageId);
    return ChatTerminalEditSvc.transition(messageId, "proposed", "applying", "applied", async () => {
      const appliedAt = new Date().toISOString();
      if (proposal.action === "added") {
        const fields = editFields(adapter, "create");
        const body = validated(adapter, "create", {
          ...adapter.createDefaults,
          ...bodyFrom(fields, Object.fromEntries(proposal.changes.map((c) => [c.field, c.to]))),
        });
        if (!body || !adapter.create) throw new HttpError("This edit no longer fits the pane — ask again in the chat", 409);
        const created = await adapter.create(caseId, userId, body, proposal.parentId ?? null);
        return { ...proposal, appliedItemId: created.id ?? null, revision: revisionOf(created), appliedAt };
      }

      const row = proposal.itemId ? await adapter.find(caseId, proposal.itemId) : null;
      if (!row) throw new HttpError(`This ${adapter.noun} has been removed since the edit was proposed`, 409);
      if (proposal.action === "removed") {
        if (adapter.undoRevision) {
          const removed = await ChatTerminalEditSvc.removeItem(adapter, caseId, row.id, userId, messageId, "apply");
          return { ...proposal, revision: revisionOf(removed), appliedAt };
        }
        // Taken just before the delete, so Undo puts back exactly what this removal took away.
        const restore = adapter.model ? await RemovalSnapshotSvc.capture(adapter.model, row.id, caseId) : null;
        if (restore && adapter.removal) restore.extras = await adapter.removal.capture(caseId, row);
        await ChatTerminalEditSvc.removeItem(adapter, caseId, row.id, userId, messageId, "apply");
        return { ...proposal, restore, appliedAt };
      }

      if (proposal.changes.some((c) => !sameEditValue(row[c.field], c.from))) {
        throw new HttpError(`This ${adapter.noun} has changed since the edit was proposed — ask again in the chat`, 409);
      }
      const body = updateBody(adapter, row, Object.fromEntries(proposal.changes.map((c) => [c.field, c.to])));
      if (!body) throw new HttpError("This edit no longer fits the pane — ask again in the chat", 409);
      const before = await storedRow(adapter, caseId, row.id);
      const written = await adapter.update(caseId, row.id, userId, body);
      const sideEffects = sideEffectsOf(before, await storedRow(adapter, caseId, row.id), proposal.changes.map((c) => c.field));
      return { ...proposal, revision: revisionOf(written), sideEffects, appliedAt };
    });
  }

  static async dismiss(consultation: { id: string; caseId: string | null }, messageId: string): Promise<ProposedEditView> {
    const { proposal } = await ChatTerminalEditSvc.load(consultation, messageId);
    return ChatTerminalEditSvc.transition(messageId, "proposed", "dismissed", "dismissed", async () => proposal);
  }

  /**
   * Puts an applied edit back. An edit is reversed field by field — and whatever else the pane's
   * write changed on the item goes back too, unless it has changed again since — refused if the
   * item has been edited again. An added item is removed. A removed item is put back under its own
   * id with everything the removal took (RemovalSnapshotSvc): its scores, cross-examination
   * questions, graph links, annotations and the links other items had to it. On the mind map,
   * whose every write is a version, Undo steps back the version Apply made.
   */
  static async undo(consultation: { id: string; caseId: string | null }, userId: string, messageId: string): Promise<ProposedEditView> {
    const { caseId, proposal, adapter } = await ChatTerminalEditSvc.load(consultation, messageId);
    return ChatTerminalEditSvc.transition(messageId, "applied", "undoing", "undone", async () => {
      const undoneAt = new Date().toISOString();
      if (adapter.undoRevision) {
        if (proposal.revision == null) throw new HttpError(`This edit can't be undone from chat — change it in the pane instead`, 409);
        await adapter.undoRevision(caseId, userId, proposal.revision);
        return { ...proposal, undoneAt };
      }
      if (proposal.action === "added") {
        const row = proposal.appliedItemId ? await adapter.find(caseId, proposal.appliedItemId) : null;
        if (!row) throw new HttpError(`This ${adapter.noun} has already been removed`, 409);
        if (adapter.remove) await ChatTerminalEditSvc.removeItem(adapter, caseId, row.id, userId, messageId, "undo");
        else throw new HttpError(`This ${adapter.noun} can't be removed from chat — remove it in the pane`, 409);
        return { ...proposal, undoneAt };
      }
      if (proposal.action === "removed") {
        if (!proposal.restore || !proposal.itemId) throw new HttpError(`This ${adapter.noun} can't be put back — add it again in the pane`, 409);
        await CaseAccess.assertCanEdit(caseId, userId);
        await RemovalSnapshotSvc.restore(proposal.restore);
        if (adapter.removal) await adapter.removal.restore(caseId, proposal.restore.extras ?? {});
        await ManualEditLog.record(caseId, userId, { pane: adapter.pane, kind: adapter.kind, itemId: proposal.itemId, action: "restored", label: proposal.label });
        return { ...proposal, appliedItemId: proposal.itemId, undoneAt };
      }
      const row = proposal.itemId ? await adapter.find(caseId, proposal.itemId) : null;
      if (!row) throw new HttpError(`This ${adapter.noun} has been removed since the edit was applied`, 409);
      if (proposal.changes.some((c) => !sameEditValue(row[c.field], c.to))) {
        throw new HttpError(`This ${adapter.noun} has changed again since the edit was applied — change it in the pane instead`, 409);
      }
      const body = updateBody(adapter, row, Object.fromEntries(proposal.changes.map((c) => [c.field, c.from])));
      if (!body) throw new HttpError(`This edit can't be undone from chat — change it in the pane instead`, 409);
      await adapter.update(caseId, row.id, userId, body);
      await ChatTerminalEditSvc.putBackSideEffects(adapter, caseId, row.id, proposal.sideEffects ?? []);
      return { ...proposal, undoneAt };
    });
  }

  /** Writes back what Apply's write changed on the item besides the edit, column by column, where
   * the column still holds what Apply left (or Undo's own write has just set it to that again) —
   * never over a change made since. */
  private static async putBackSideEffects(adapter: TerminalEditAdapter, caseId: string, id: string, effects: NonNullable<ProposedEdit["sideEffects"]>) {
    if (!effects.length || !adapter.model) return;
    const now = await storedRow(adapter, caseId, id);
    if (!now) return;
    const types = modelFields(adapter.model);
    const data: Record<string, unknown> = {};
    for (const e of effects) {
      if (!sameJson(now[e.field], e.after) || sameJson(now[e.field], e.before)) continue;
      const type = types.get(e.field);
      data[e.field] =
        e.before === null ? (type === "Json" ? Prisma.DbNull : null) : type === "DateTime" && typeof e.before === "string" ? new Date(e.before) : e.before;
    }
    if (!Object.keys(data).length) return;
    const delegate = (prisma as unknown as Record<string, { updateMany(a: unknown): Promise<unknown> }>)[
      adapter.model.charAt(0).toLowerCase() + adapter.model.slice(1)
    ];
    await delegate.updateMany({ where: adapter.rowWhere ? adapter.rowWhere(caseId, id) : { id }, data });
  }

  /** Removes a case item through its pane, and records it the way a DELETE under /my-cases does
   * (recordCaseItemDeletions) — a chat Apply or Undo doesn't pass through that route. */
  private static async removeItem(adapter: TerminalEditAdapter, caseId: string, id: string, userId: string, messageId: string, step: "apply" | "undo") {
    if (!adapter.remove) throw new HttpError(`This ${adapter.noun} can't be removed from chat — remove it in the pane`, 409);
    const removed = await adapter.remove(caseId, id, userId);
    await SecurityAuditSvc.record({
      action: "case.item_deleted",
      targetType: "case_item",
      targetId: id,
      caseId,
      payload: { route: `/api/chat/consultations/:consultationId/messages/:messageId/proposed-edit/${step}`, kind: adapter.kind, messageId },
    });
    return removed;
  }

  /** The card's view of the proposal on each of these replies. */
  static view(row: { status: string; payload: unknown } | null | undefined): ProposedEditView | null {
    if (!row) return null;
    return { ...(row.payload as ProposedEdit), status: row.status as ProposedEditStatus };
  }
}
