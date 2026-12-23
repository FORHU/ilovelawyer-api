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
  /** An added item that belongs to another (a theory's claim, a map point's branch): that item. */
  parentId?: string | null;
  parentLabel?: string | null;
  /** The item Apply created (added), or the removed item once Undo has put it back. */
  appliedItemId?: string | null;
  /** For a pane whose writes are versions (the mind map): the version Apply made. */
  revision?: number | null;
  /** Columns the pane's own write changed on an edited item besides the edit's fields (a damages
   * amount clears its basis), so Undo can put them back too. Values as JSON. */
  sideEffects?: { field: string; before: unknown; after: unknown }[] | null;
  /** Everything Apply's removal took away, kept so Undo can put the item back whole. */
  restore?: RemovalSnapshot | null;
  appliedAt?: string | null;
  undoneAt?: string | null;
}

/** The card's view of a proposal: the payload plus its status. */
export type ProposedEditView = ProposedEdit & { status: ProposedEditStatus };

/**
 * What a removal takes with it (RemovalSnapshotSvc.capture), so Undo can put the item back under
 * its own id with everything that hung off it. Rows are as stored, in JSON form.
 */
export interface RemovalSnapshot {
  version: 1;
  /** The item first, then what the database deleted with it, each parent before its children. */
  rows: { model: string; data: Record<string, unknown> }[];
  /** Links the database cleared: `field` on rows `ids` of `model` pointed at `value`. */
  links: { model: string; field: string; ids: string[]; value: string }[];
  graphNodes: Record<string, unknown>[];
  graphEdges: Record<string, unknown>[];
  caseEdges: Record<string, unknown>[];
  annotations: Record<string, unknown>[];
  /** What the pane's own delete did besides (TerminalEditAdapter.removal). */
  extras?: Record<string, unknown>;
  takenAt: string;
}
