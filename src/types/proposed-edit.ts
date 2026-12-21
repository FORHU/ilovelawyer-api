import type { ManualEditKind, ManualEditPane } from "./manual-edit";

/** A field value as a proposal carries it: dates as YYYY-MM-DD, everything else as stored. */
export type EditValue = string | number | boolean | null;

/** What a chat-proposed edit does to its item. The same words the change log uses. */
export type ProposedEditAction = "added" | "edited" | "removed";

/** proposed → applied → undone, or proposed → dismissed. "applying"/"undoing" only while a request
 * holds the row; a failed Apply or Undo puts it back. */
export type ProposedEditStatus = "proposed" | "applying" | "applied" | "undoing" | "undone" | "dismissed";

export interface ProposedEditChange {
  field: string;
  /** The item's value when the edit was proposed — Apply refuses if it has changed since. Null on
   * an added item. */
  from: EditValue;
  to: EditValue;
}

/**
 * One change to one Terminal pane item, offered on a confirm card under a case chat reply
 * (MessageProposedEdit.payload). `target` names the pane adapter (terminal-edit-adapters.ts) that
 * applies it through the pane's own service, so every check and change-log row the pane makes by
 * hand applies here too.
 */
export interface ProposedEdit {
  version: 1;
  target: string;
  pane: ManualEditPane;
  kind: ManualEditKind;
  action: ProposedEditAction;
  /** The item edited or removed; null for an added item until Apply creates it. */
  itemId: string | null;
  /** The item's name or title, as the card shows it. */
  label: string;
  changes: ProposedEditChange[];
  /** The item Apply created (added) or Undo recreated (removed) — what Undo or the pane links to. */
  appliedItemId?: string | null;
  /** A removed item's fields, kept by Apply so Undo can add it back. */
  restore?: Record<string, EditValue> | null;
  appliedAt?: string | null;
  undoneAt?: string | null;
}

/** The card's view of a proposal: the payload plus its status. */
export type ProposedEditView = ProposedEdit & { status: ProposedEditStatus };
