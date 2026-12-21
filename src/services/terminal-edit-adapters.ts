import type Joi from "joi";
import { FindingCategory, type Prisma } from "@prisma/client";
import type { ManualEditKind, ManualEditPane } from "../types/manual-edit";
import type { EditValue } from "../types/proposed-edit";
import { FINDING_TAGS_BY_CATEGORY } from "../constants";
import {
  createAuthoritySchema,
  createDamageSchema,
  createFindingSchema,
  createRiskSchema,
  createTimelineSchema,
  createWitnessSchema,
  updateAuthoritySchema,
  updateDamageSchema,
  updateFindingSchema,
  updateRiskSchema,
  updateTimelineSchema,
  updateWitnessSchema,
} from "../validation/case-terminal.validation";
import WitnessRepo from "../repositories/witness.repository";
import CaseFindingRepo from "../repositories/case-finding.repository";
import CaseRiskRepo from "../repositories/case-risk.repository";
import CaseTimelineRepo from "../repositories/case-timeline.repository";
import DamageClaimRepo from "../repositories/damage-claim.repository";
import CaseAuthorityRepo from "../repositories/case-authority.repository";
import WitnessSvc from "./witness.service";
import CaseFindingSvc from "./case-finding.service";
import CaseRiskSvc from "./case-risk.service";
import CaseTimelineSvc from "./case-timeline.service";
import DamageClaimSvc from "./damage-claim.service";
import CaseAuthoritySvc from "./case-authority.service";
import { damageHeadKey } from "../utils/damages-extract-parse";

/**
 * The Terminal panes the case chat may change, one adapter per kind of item. An adapter only says
 * where the pane's items are and which of their fields a chat edit may set; the write itself goes
 * through the pane's own service — the same call, Joi schema, permission check and change-log row
 * as an edit made in the pane by hand. Nothing here writes to the database directly.
 *
 * The AI Legal Assistant (chat) and AI Reasoning (trace) panes are never editable from chat, and
 * have no adapter. Panes whose edits need more than one plain field write (procedure, theories,
 * reconstruction, the evidence matrix, the mind map, decisions, Red Team) are not here yet.
 */

export type EditFieldKind = "text" | "enum" | "number" | "date" | "boolean";

export interface EditField {
  name: string;
  kind: EditFieldKind;
  /** The values an enum field takes. */
  options?: string[];
  /** Whether the field can be cleared (set to null). */
  nullable: boolean;
}

type Row = { id: string } & Record<string, unknown>;

export interface TerminalEditAdapter {
  /** Stable key a proposal stores, e.g. "witness" or "finding.WEAKNESS". */
  key: string;
  pane: ManualEditPane;
  kind: ManualEditKind;
  /** The pane as a lawyer would name it, for the extractor's prompt. */
  paneTitle: string;
  /** One item, in words — "witness", "weakness". */
  noun: string;
  /** The field holding the item's name. */
  titleField: string;
  /** Fields a chat edit may set, in the order the card lists them. */
  fields: string[];
  /** Values every new item gets that the lawyer doesn't choose (a finding's category). */
  createDefaults?: Record<string, unknown>;
  createSchema: Joi.ObjectSchema;
  updateSchema: Joi.ObjectSchema;
  /** Narrows an enum's options beyond the schema (a finding's tags depend on its category). */
  options?: Partial<Record<string, readonly string[]>>;
  list(caseId: string): Promise<Row[]>;
  find(caseId: string, id: string): Promise<Row | null>;
  create(caseId: string, userId: string, body: Record<string, unknown>): Promise<{ id: string }>;
  update(caseId: string, id: string, userId: string, body: Record<string, unknown>): Promise<unknown>;
  remove(caseId: string, id: string, userId: string): Promise<unknown>;
  /** The table the item lives in — what a chat removal snapshots so Undo can put it back whole. */
  model: Prisma.ModelName;
  /** What the pane's delete does beyond the database's own cascades, kept by Apply and reversed by
   * Undo (a removed AI damages item is remembered as dismissed so the next run doesn't re-add it). */
  removal?: {
    capture(caseId: string, row: Row): Promise<Record<string, unknown>>;
    restore(caseId: string, captured: Record<string, unknown>): Promise<void>;
  };
}

// The pane services take their own input types; the body has already passed the same Joi schema
// their controller uses, so it is handed over as that type.
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

function findingAdapter(category: FindingCategory, pane: ManualEditPane, paneTitle: string, noun: string): TerminalEditAdapter {
  return {
    key: `finding.${category}`,
    pane,
    kind: "finding",
    paneTitle,
    noun,
    titleField: "label",
    fields: ["label", "detail", "tag"],
    createDefaults: { category },
    createSchema: createFindingSchema,
    updateSchema: updateFindingSchema,
    options: { tag: FINDING_TAGS_BY_CATEGORY[category] },
    list: (caseId) => CaseFindingRepo.list(caseId, category) as Promise<Row[]>,
    find: async (caseId, id) => {
      const row = await CaseFindingRepo.find(id, caseId);
      return row && row.category === category ? (row as Row) : null;
    },
    create: (caseId, userId, body) => CaseFindingSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => CaseFindingSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CaseFindingSvc.delete(caseId, id, userId),
    model: "CaseFinding",
  };
}

export const TERMINAL_EDIT_ADAPTERS: readonly TerminalEditAdapter[] = [
  {
    key: "witness",
    pane: "witnesses",
    kind: "witness",
    paneTitle: "Witnesses",
    noun: "witness",
    titleField: "name",
    fields: ["name", "role", "status", "calledBy", "statementDueOn", "statementReceived", "summary", "contact", "notes"],
    createSchema: createWitnessSchema,
    updateSchema: updateWitnessSchema,
    list: (caseId) => WitnessRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => WitnessRepo.find(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => WitnessSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => WitnessSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => WitnessSvc.delete(caseId, id, userId),
    model: "Witness",
  },
  findingAdapter("LEGAL_ISSUE", "legalIssues", "Legal Issues", "legal issue"),
  findingAdapter("STRENGTH", "strengths", "Strengths", "strength"),
  findingAdapter("WEAKNESS", "weaknesses", "Weaknesses", "weakness"),
  findingAdapter("ATTACK_STRATEGY", "attackStrategy", "Attack Strategy", "attack strategy"),
  findingAdapter("DEFENSE_STRATEGY", "defenseStrategy", "Defense Strategy", "defense strategy"),
  {
    key: "risk",
    pane: "command",
    kind: "risk",
    paneTitle: "Risks (Case Summary)",
    noun: "risk",
    titleField: "title",
    fields: ["title", "severity", "status", "confidence", "description"],
    createSchema: createRiskSchema,
    updateSchema: updateRiskSchema,
    list: (caseId) => CaseRiskRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => CaseRiskRepo.find(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => CaseRiskSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => CaseRiskSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CaseRiskSvc.delete(caseId, id, userId),
    model: "CaseRisk",
  },
  {
    key: "timelineEntry",
    pane: "evidence",
    kind: "timelineEntry",
    paneTitle: "Timeline (Evidence & Timeline)",
    noun: "timeline event",
    titleField: "title",
    fields: ["title", "occurredOn", "status", "description"],
    createDefaults: { source: "LAWYER" },
    createSchema: createTimelineSchema,
    updateSchema: updateTimelineSchema,
    list: (caseId) => CaseTimelineRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => CaseTimelineRepo.findById(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => CaseTimelineSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => CaseTimelineSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CaseTimelineSvc.delete(caseId, id, userId),
    model: "CaseTimelineEvent",
  },
  {
    key: "damage",
    pane: "damages",
    kind: "damage",
    paneTitle: "Damages & Remedies",
    noun: "damages or remedy item",
    titleField: "title",
    fields: ["title", "kind", "amount", "dueDate", "done", "description"],
    createSchema: createDamageSchema,
    updateSchema: updateDamageSchema,
    list: (caseId) => DamageClaimRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => DamageClaimRepo.findById(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => DamageClaimSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => DamageClaimSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => DamageClaimSvc.delete(caseId, id, userId),
    model: "DamageClaim",
    removal: {
      // Deleting an AI-found item records it as dismissed; undoing that delete forgets it again,
      // unless it had already been dismissed before.
      capture: async (caseId, row) => {
        if (row.source !== "AI") return {};
        const key = damageHeadKey(String(row.kind), String(row.title));
        const dismissed = await DamageClaimRepo.listDismissedKeys(caseId);
        return { dismissalKey: key, alreadyDismissed: dismissed.has(key) };
      },
      restore: async (caseId, captured) => {
        if (typeof captured.dismissalKey === "string" && captured.alreadyDismissed === false) {
          await DamageClaimRepo.undismiss(caseId, captured.dismissalKey);
        }
      },
    },
  },
  {
    key: "authority",
    pane: "law",
    kind: "authority",
    paneTitle: "Law & Precedent",
    noun: "authority",
    titleField: "title",
    // Its kind (statute or case) is fixed once added; the pane can't change it either.
    fields: ["title", "kind", "stance", "citation", "subtitle", "rationale"],
    createSchema: createAuthoritySchema,
    updateSchema: updateAuthoritySchema,
    list: (caseId) => CaseAuthorityRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => CaseAuthorityRepo.find(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => CaseAuthoritySvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => CaseAuthoritySvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CaseAuthoritySvc.delete(caseId, id, userId),
    model: "CaseAuthority",
  },
];

/** Panes no chat edit may ever target. */
export const NEVER_CHAT_EDITABLE_PANES: readonly string[] = ["chat", "trace"];

export function terminalEditAdapter(key: string): TerminalEditAdapter | undefined {
  return TERMINAL_EDIT_ADAPTERS.find((a) => a.key === key);
}

/**
 * The fields of `adapter` a chat edit may set when adding (`mode` "create") or editing an item,
 * typed from the pane's own Joi schema: a string with a fixed set of values is an enum, "" and null
 * in its allow list don't count as options. A field the schema for that mode doesn't take is left
 * out (an authority's kind can be chosen when adding it, not changed afterwards).
 */
export function editFields(adapter: TerminalEditAdapter, mode: "create" | "update"): EditField[] {
  const keys = ((mode === "create" ? adapter.createSchema : adapter.updateSchema).describe().keys ?? {}) as Record<
    string,
    { type?: string; allow?: unknown[]; flags?: { only?: boolean } }
  >;
  return adapter.fields.flatMap((name): EditField[] => {
    const d = keys[name];
    if (!d) return [];
    const allow = d.allow ?? [];
    const nullable = allow.includes(null);
    const values = allow.filter((v): v is string => typeof v === "string" && v !== "");
    if (d.type === "string" && d.flags?.only && values.length) {
      const narrowed = adapter.options?.[name];
      return [{ name, kind: "enum", options: narrowed ? values.filter((v) => narrowed.includes(v)) : values, nullable }];
    }
    const kind: EditFieldKind = d.type === "number" ? "number" : d.type === "date" ? "date" : d.type === "boolean" ? "boolean" : "text";
    return [{ name, kind, nullable }];
  });
}

/** A stored value as a proposal compares and shows it: a date as YYYY-MM-DD, a Decimal as a
 * number, anything missing as null. */
export function toEditValue(value: unknown): EditValue {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (typeof (value as { toNumber?: () => number }).toNumber === "function") return (value as { toNumber: () => number }).toNumber();
  return String(value);
}

/** Whether a stored value still reads as `expected`. "" and null both mean empty. */
export function sameEditValue(actual: unknown, expected: EditValue): boolean {
  const a = toEditValue(actual);
  const empty = (v: EditValue) => v === null || v === "";
  if (empty(a) && empty(expected)) return true;
  return a === expected;
}
