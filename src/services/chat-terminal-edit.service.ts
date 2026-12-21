import { runAsChatEdit } from "../lib/request-context";
import MessageProposedEditRepo from "../repositories/message-proposed-edit.repository";
import ChatRepo from "../repositories/chat.repository";
import CaseRepo from "../repositories/case.repository";
import HttpError from "../utils/http-error";
import SecurityAuditSvc from "./security-audit.service";
import logger from "../utils/logger";
import { callChatWonderRest, getChatWonderSessionId } from "../utils/chatWonder";
import type { TenantCode } from "../types/tenant-code";
import {
  EDIT_CATALOG_MAX_ITEMS,
  EDIT_CATALOG_VALUE_MAX_CHARS,
  EDIT_INTENT_THRESHOLD,
  editIntentProbability,
  parseTerminalEditReply,
  terminalEditInstruction,
  terminalEditsEnabled,
  type EditCatalogEntry,
  type TerminalEditReply,
} from "../utils/terminal-edit-intent";
import {
  TERMINAL_EDIT_ADAPTERS,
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
const cut = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/** A value the extractor gave for `field`, as the pane stores it — or undefined when it isn't one
 * the field takes. Enum options match case-blind and come back as the option itself. */
export function coerceEditValue(field: EditField, value: EditValue): EditValue | undefined {
  if (value === null) return field.nullable ? null : field.kind === "text" ? "" : undefined;
  switch (field.kind) {
    case "enum": {
      const option = field.options?.find((o) => o.toLowerCase() === String(value).trim().toLowerCase().replace(/\s+/g, "_"));
      return option;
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
  const { error, value } = schema.validate(body);
  return error ? null : (value as Record<string, unknown>);
}

const titleOf = (adapter: TerminalEditAdapter, row: Row) => String(row[adapter.titleField] ?? "").trim() || `Untitled ${adapter.noun}`;

/**
 * Terminal edits proposed from the case chat (Phases 3–4 of the chat ↔ Terminal wiring): reading a
 * message for one, keeping it on the reply as a card, and Apply / Dismiss / Undo. Every write goes
 * through the pane's own service via its adapter, inside runAsChatEdit, so it is checked like a
 * hand edit and its change-log row is tagged with the reply that proposed it.
 */
export default class ChatTerminalEditSvc {
  /** Every editable pane and its items, as the extractor is shown them, with refs back to rows. */
  static async catalog(caseId: string): Promise<{ entries: EditCatalogEntry[]; items: CatalogItems }> {
    const items: CatalogItems = new Map();
    const lists = await Promise.all(TERMINAL_EDIT_ADAPTERS.map((a) => a.list(caseId).catch(() => [] as Row[])));
    const describe = (fields: EditField[]) => fields.map((f) => ({ name: f.name, type: f.kind, ...(f.options && { options: f.options }) }));
    const entries = TERMINAL_EDIT_ADAPTERS.map((adapter, i): EditCatalogEntry => {
      const update = editFields(adapter, "update");
      const create = editFields(adapter, "create");
      const rows = lists[i].slice(0, EDIT_CATALOG_MAX_ITEMS);
      const listed = rows.map((row, n) => {
        const ref = `${adapter.key}:${n + 1}`;
        items.set(ref, { adapter, row });
        const values: Record<string, EditValue> = {};
        for (const f of update) {
          const v = toEditValue(row[f.name]);
          if (v === null || v === "") continue;
          values[f.name] = typeof v === "string" ? cut(v, EDIT_CATALOG_VALUE_MAX_CHARS) : v;
        }
        return { ref, values };
      });
      const sameFields = create.length === update.length && create.every((f, k) => f.name === update[k].name);
      return {
        target: adapter.key,
        pane: adapter.paneTitle,
        item: adapter.noun,
        fields: describe(update),
        ...(!sameFields && { addFields: describe(create) }),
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
    if (!adapter) return null;
    const base = { version: 1 as const, target: adapter.key, pane: adapter.pane, kind: adapter.kind, action: reply.action };

    if (reply.action === "added") {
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
      return { ...base, itemId: null, label: title.trim(), changes };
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
    const body = bodyFrom(fields, Object.fromEntries(changes.map((c) => [c.field, c.to])));
    if (!validated(adapter, "update", body)) return null;
    return { ...base, itemId: row.id, label: titleOf(adapter, row), changes };
  }

  /**
   * Reads one case chat message for a Terminal edit. Off unless USE_CHAT_TERMINAL_EDITS; a message
   * Jev doesn't read as an edit request costs that one call. Never throws — a failure is "none".
   */
  static async propose(input: {
    caseId: string;
    userId: string;
    message: string;
    tenantCode?: TenantCode;
    consultationId?: string;
  }): Promise<ProposeOutcome> {
    if (!terminalEditsEnabled() || !input.message?.trim()) return { kind: "none" };
    try {
      // A client's own workspace case has no Terminal of the lawyer's to edit.
      if (await CaseRepo.isClientWorkspaceCase(input.caseId)) return { kind: "none" };
      const probability = await editIntentProbability(input.message);
      if (probability === null || probability < EDIT_INTENT_THRESHOLD) return { kind: "none" };
      const { entries, items } = await ChatTerminalEditSvc.catalog(input.caseId);
      const data = JSON.stringify({ message: input.message, terminal: entries });
      const reply = await callChatWonderRest(`${terminalEditInstruction()}\n${data}`, await getChatWonderSessionId(), undefined, input.tenantCode, {
        usage: { feature: "terminalEditExtract", userId: input.userId, caseId: input.caseId, consultationId: input.consultationId },
      });
      const parsed = parseTerminalEditReply(String(reply.response ?? reply.intermediate_response ?? ""));
      const proposal = ChatTerminalEditSvc.toProposal(parsed, items);
      logger.info("Chat Terminal edit read", {
        caseId: input.caseId,
        consultationId: input.consultationId,
        probability,
        reply: parsed.kind,
        target: parsed.kind === "edit" ? parsed.target : null,
        proposed: Boolean(proposal),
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
    const show = (v: EditValue) => (v === null || v === "" ? "(empty)" : String(v));
    if (p.action === "removed") return `${where}: remove the ${noun} "${p.label}"`;
    if (p.action === "added") return `${where}: add the ${noun} "${p.label}" (${p.changes.map((c) => `${c.field}: ${show(c.to)}`).join("; ")})`;
    return `${where}: change the ${noun} "${p.label}" (${p.changes.map((c) => `${c.field}: ${show(c.from)} → ${show(c.to)}`).join("; ")})`;
  }

  /** What the reply is told, so it neither claims the edit is done nor ignores the request. */
  static contextFor(outcome: ProposeOutcome): string {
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
    return "";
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
    if (!adapter) throw new HttpError("This kind of edit can no longer be applied from chat", 409);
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
        if (!body) throw new HttpError("This edit no longer fits the pane — ask again in the chat", 409);
        const created = await adapter.create(caseId, userId, body);
        return { ...proposal, appliedItemId: created.id, appliedAt };
      }

      const row = proposal.itemId ? await adapter.find(caseId, proposal.itemId) : null;
      if (!row) throw new HttpError(`This ${adapter.noun} has been removed since the edit was proposed`, 409);
      if (proposal.action === "removed") {
        const restore = ChatTerminalEditSvc.restorable(adapter, row);
        await ChatTerminalEditSvc.removeItem(adapter, caseId, row.id, userId, messageId, "apply");
        return { ...proposal, restore, appliedAt };
      }

      if (proposal.changes.some((c) => !sameEditValue(row[c.field], c.from))) {
        throw new HttpError(`This ${adapter.noun} has changed since the edit was proposed — ask again in the chat`, 409);
      }
      const body = validated(adapter, "update", bodyFrom(editFields(adapter, "update"), Object.fromEntries(proposal.changes.map((c) => [c.field, c.to]))));
      if (!body) throw new HttpError("This edit no longer fits the pane — ask again in the chat", 409);
      await adapter.update(caseId, row.id, userId, body);
      return { ...proposal, appliedAt };
    });
  }

  static async dismiss(consultation: { id: string; caseId: string | null }, messageId: string): Promise<ProposedEditView> {
    const { proposal } = await ChatTerminalEditSvc.load(consultation, messageId);
    return ChatTerminalEditSvc.transition(messageId, "proposed", "dismissed", "dismissed", async () => proposal);
  }

  /** Puts an applied edit back: an edit is reversed field by field (refused if the item has been
   * changed again since), an added item is removed, and a removed item is added back — as a new item,
   * with the fields its pane form takes (scores, links and notes made by other features don't
   * return). */
  static async undo(consultation: { id: string; caseId: string | null }, userId: string, messageId: string): Promise<ProposedEditView> {
    const { caseId, proposal, adapter } = await ChatTerminalEditSvc.load(consultation, messageId);
    return ChatTerminalEditSvc.transition(messageId, "applied", "undoing", "undone", async () => {
      const undoneAt = new Date().toISOString();
      if (proposal.action === "added") {
        const row = proposal.appliedItemId ? await adapter.find(caseId, proposal.appliedItemId) : null;
        if (!row) throw new HttpError(`This ${adapter.noun} has already been removed`, 409);
        await ChatTerminalEditSvc.removeItem(adapter, caseId, row.id, userId, messageId, "undo");
        return { ...proposal, undoneAt };
      }
      if (proposal.action === "removed") {
        const body = proposal.restore ? validated(adapter, "create", { ...adapter.createDefaults, ...stripNulls(proposal.restore) }) : null;
        if (!body) throw new HttpError(`This ${adapter.noun} can't be added back — add it again in the pane`, 409);
        const created = await adapter.create(caseId, userId, body);
        return { ...proposal, appliedItemId: created.id, undoneAt };
      }
      const row = proposal.itemId ? await adapter.find(caseId, proposal.itemId) : null;
      if (!row) throw new HttpError(`This ${adapter.noun} has been removed since the edit was applied`, 409);
      if (proposal.changes.some((c) => !sameEditValue(row[c.field], c.to))) {
        throw new HttpError(`This ${adapter.noun} has changed again since the edit was applied — change it in the pane instead`, 409);
      }
      const body = validated(adapter, "update", bodyFrom(editFields(adapter, "update"), Object.fromEntries(proposal.changes.map((c) => [c.field, c.from]))));
      if (!body) throw new HttpError(`This edit can't be undone from chat — change it in the pane instead`, 409);
      await adapter.update(caseId, row.id, userId, body);
      return { ...proposal, undoneAt };
    });
  }

  /** Removes a case item through its pane, and records it the way a DELETE under /my-cases does
   * (recordCaseItemDeletions) — a chat Apply or Undo doesn't pass through that route. */
  private static async removeItem(adapter: TerminalEditAdapter, caseId: string, id: string, userId: string, messageId: string, step: "apply" | "undo") {
    await adapter.remove(caseId, id, userId);
    await SecurityAuditSvc.record({
      action: "case.item_deleted",
      targetType: "case_item",
      targetId: id,
      caseId,
      payload: { route: `/api/chat/consultations/:consultationId/messages/:messageId/proposed-edit/${step}`, kind: adapter.kind, messageId },
    });
  }

  /** The fields a removed item's pane form would add it back with — everything its create schema
   * takes, as stored. */
  static restorable(adapter: TerminalEditAdapter, row: Row): Record<string, EditValue> {
    const keys = Object.keys(adapter.createSchema.describe().keys ?? {});
    const restore: Record<string, EditValue> = {};
    for (const key of keys) {
      const value = toEditValue(row[key]);
      if (value !== null) restore[key] = value;
    }
    return restore;
  }

  /** The card's view of the proposal on each of these replies. */
  static view(row: { status: string; payload: unknown } | null | undefined): ProposedEditView | null {
    if (!row) return null;
    return { ...(row.payload as ProposedEdit), status: row.status as ProposedEditStatus };
  }
}

function stripNulls(values: Record<string, EditValue>): Record<string, EditValue> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== null));
}
