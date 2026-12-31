import Joi from "joi";
import { FindingCategory, type Prisma } from "@prisma/client";
import type { ManualEditKind, ManualEditPane } from "../types/manual-edit";
import type { EditValue, ProposedEditAction } from "../types/proposed-edit";
import { FINDING_TAGS_BY_CATEGORY } from "../constants";
import {
  createAuthoritySchema,
  createDamageSchema,
  createFindingSchema,
  createRiskSchema,
  createTimelineSchema,
  createWitnessSchema,
  createProcedureItemSchema,
  createTheorySchema,
  addTheoryClaimSchema,
  addTheoryAssumptionSchema,
  addTheoryOpenQuestionSchema,
  updateProcedureItemSchema,
  updateTheorySchema,
  updateTheoryClaimSchema,
  updateContradictionSchema,
  updateMissingEvidenceSchema,
  upsertMatrixSchema,
  updateCitationSchema,
  updateCrossExamQuestionSchema,
  updateReconstructionSchema,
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
import { updateCaseSchema } from "../validation/case.validation";
import ProceduralDeadlineRepo from "../repositories/procedural-deadline.repository";
import CaseTheoryRepo from "../repositories/case-theory.repository";
import EvidenceRepo from "../repositories/evidence.repository";
import MissingEvidenceRepo from "../repositories/missing-evidence.repository";
import DocumentRepo from "../repositories/document.repository";
import CrossExaminationRepo from "../repositories/cross-examination.repository";
import CitationCheckRepo from "../repositories/citation-check.repository";
import DecisionRecordRepo from "../repositories/decision-record.repository";
import CaseReconstructionRepo from "../repositories/case-reconstruction.repository";
import CaseEdgeRepo from "../repositories/case-edge.repository";
import CaseRepo from "../repositories/case.repository";
import ProceduralDeadlineSvc from "./procedural-deadline.service";
import CaseTheorySvc from "./case-theory.service";
import EvidenceIntelligenceSvc from "./evidence-intelligence.service";
import MissingEvidenceAiSvc from "./missing-evidence-ai.service";
import CrossExaminationSvc from "./cross-examination.service";
import CitationCheckSvc from "./citation-check.service";
import DecisionRecordSvc from "./decision-record.service";
import CaseReconstructionSvc from "./case-reconstruction.service";
import CaseSvc from "./case.service";
import CaseChangeReads from "./case-change-reads";
import CaseMindMapEditSvc from "./case-mind-map-edit.service";
import ManualEditLog from "./manual-edit-log.service";
import RemovalSnapshotSvc from "./removal-snapshot.service";
import { fieldChanges } from "../utils/manual-edit-changes";
import HttpError from "../utils/http-error";
import prisma from "../lib/prisma";
import type { MindMapItem } from "../utils/response-parser";

/**
 * The Terminal panes the case chat may change, one adapter per kind of item. An adapter only says
 * where the pane's items are and which of their fields a chat edit may set; the write itself goes
 * through the pane's own service — the same call, Joi schema, permission check and change-log row
 * as an edit made in the pane by hand. Nothing here writes to the database directly.
 *
 * The AI Legal Assistant (chat) and AI Reasoning (trace) panes are never editable from chat, and
 * have no adapter. Nor do Audio Overview (generated media), Red Team (an assessment the pane
 * regenerates, with nothing a lawyer edits in it) or procedural deadlines (computed from a court
 * rule and a trigger date; the pane only confirms or recomputes them).
 */

export type EditFieldKind = "text" | "enum" | "number" | "date" | "boolean";

export interface EditField {
  name: string;
  kind: EditFieldKind;
  /** The values an enum field takes. */
  options?: string[];
  /** How the pane shows those values, where it shows them differently (see TerminalEditAdapter). */
  shownAs?: Record<string, string>;
  /** Whether the field can be cleared (set to null). */
  nullable: boolean;
}

type Row = { id: string } & Record<string, unknown>;

/** What a pane write returns: the new item's id when adding, and for a pane whose edits are saved
 * as versions (the mind map), the version the write made — what Undo steps back from. */
export interface AdapterWrite {
  id?: string;
  revision?: number;
}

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
  /** The item's name, where it isn't one field (a contradiction is "fact: one vs other"). */
  title?(row: Row): string;
  /** Fields a chat edit may set, in the order the card lists them. */
  fields: string[];
  /** Values every new item gets that the lawyer doesn't choose (a finding's category). */
  createDefaults?: Record<string, unknown>;
  /** Absent for a pane that can't add items by hand (contradictions are found by a scan). */
  createSchema?: Joi.ObjectSchema;
  updateSchema: Joi.ObjectSchema;
  /** Narrows an enum's options beyond the schema (a finding's tags depend on its category). */
  options?: Partial<Record<string, readonly string[]>>;
  /** How the pane shows an enum's options, where that isn't the option's own name: the Case
   * Summary shows a key issue's severity as a High, Medium or Low priority. Lets the extractor
   * read "make it medium" as the option the pane would save. */
  shownAs?: Partial<Record<string, Readonly<Record<string, string>>>>;
  /** An item that belongs to another — a theory's claim — is added to an item of this target. */
  parent?: string;
  /** What the item sits in, shown to the extractor beside it (a claim's theory, a point's branch). */
  within?(row: Row): string | null;
  list(caseId: string): Promise<Row[]>;
  find(caseId: string, id: string): Promise<Row | null>;
  create?(caseId: string, userId: string, body: Record<string, unknown>, parentId: string | null): Promise<AdapterWrite>;
  update(caseId: string, id: string, userId: string, body: Record<string, unknown>): Promise<AdapterWrite | unknown>;
  /** Absent for a pane that can't remove items by hand. */
  remove?(caseId: string, id: string, userId: string): Promise<AdapterWrite | unknown>;
  /** The table the item lives in. A removal snapshots its row there (and everything hanging off
   * it), and an edit notes what else the pane's write changed on it, so Undo can put all of it
   * back. Absent where Undo steps back a version instead (undoRevision). */
  model?: Prisma.ModelName;
  /** How the item's row is found in `model` when the item's id isn't the row's (an evidence
   * rating is keyed by its document). */
  rowWhere?(caseId: string, id: string): Record<string, unknown>;
  /** What the pane's delete does beyond the database's own cascades, kept by Apply and reversed by
   * Undo (a removed AI damages item is remembered as dismissed so the next run doesn't re-add it). */
  removal?: {
    capture(caseId: string, row: Row): Promise<Record<string, unknown>>;
    restore(caseId: string, captured: Record<string, unknown>): Promise<void>;
  };
  /** Undo for a pane whose every write is a version: step back the version Apply made. */
  undoRevision?(caseId: string, userId: string, revision: number): Promise<void>;
}

/** What a chat edit may do to an adapter's items: always edit; add and remove where the pane can. */
export function adapterActions(adapter: TerminalEditAdapter): ProposedEditAction[] {
  return [...(adapter.create && adapter.createSchema ? (["added"] as const) : []), "edited", ...(adapter.remove ? (["removed"] as const) : [])];
}

// The pane services take their own input types; the body has already passed the same Joi schema
// their controller uses, so it is handed over as that type.
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * The Case Summary's key issues are its risks and the open legal issues and weaknesses, each shown
 * with a priority (ilovelawyer-app command-panel.tsx and case-summary-view.ts). A risk's priority is
 * its severity: High is FATAL or MAJOR, Medium UNVERIFIED or DEADLINE, Low MISSING_EVIDENCE, and
 * picking a priority in the pane saves MAJOR, UNVERIFIED or MISSING_EVIDENCE. A finding's comes from
 * its tag: a contested legal issue or a material weakness is High, any other open one Medium.
 */
const RISK_SEVERITY_SHOWN_AS: Readonly<Record<string, string>> = {
  MAJOR: "High priority",
  FATAL: "High priority (fatal)",
  UNVERIFIED: "Medium priority",
  DEADLINE: "Medium priority (deadline)",
  MISSING_EVIDENCE: "Low priority",
};
const KEY_ISSUE_TAG_SHOWN_AS: Partial<Record<FindingCategory, Readonly<Record<string, string>>>> = {
  LEGAL_ISSUE: {
    CONTESTED: "Contested (a High priority key issue on the Case Summary)",
    OPEN: "Open (a Medium priority key issue on the Case Summary)",
    BRIEFING: "Briefing (a Medium priority key issue on the Case Summary)",
    RESOLVED: "Resolved (no longer a key issue)",
  },
  WEAKNESS: {
    MATERIAL: "Material (a High priority key issue on the Case Summary)",
    // The Weaknesses pane shows a minor weakness as "Open".
    MINOR: "Open (a Medium priority key issue on the Case Summary)",
    CLOSED: "Closed (no longer a key issue)",
  },
};

function findingAdapter(category: FindingCategory, pane: ManualEditPane, paneTitle: string, noun: string): TerminalEditAdapter {
  const shownAs = KEY_ISSUE_TAG_SHOWN_AS[category];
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
    ...(shownAs && { shownAs: { tag: shownAs } }),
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
    // The Witnesses pane shows OUTSTANDING as "Incomplete".
    shownAs: { status: { OUTSTANDING: "Incomplete" } },
    createSchema: createWitnessSchema,
    updateSchema: updateWitnessSchema,
    list: (caseId) => WitnessRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => WitnessRepo.find(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => WitnessSvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => WitnessSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => WitnessSvc.delete(caseId, id, userId),
    model: "Witness",
  },
  findingAdapter("LEGAL_ISSUE", "legalIssues", "Legal Issues (open ones are also key issues on the Case Summary)", "legal issue"),
  findingAdapter("STRENGTH", "strengths", "Strengths", "strength"),
  findingAdapter("WEAKNESS", "weaknesses", "Weaknesses (open ones are also key issues on the Case Summary)", "weakness"),
  findingAdapter("ATTACK_STRATEGY", "attackStrategy", "Attack Strategy", "attack strategy"),
  findingAdapter("DEFENSE_STRATEGY", "defenseStrategy", "Defense Strategy", "defense strategy"),
  {
    key: "risk",
    pane: "command",
    kind: "risk",
    // The key issues the lawyer adds on the Case Summary; the pane calls a risk's severity its priority.
    paneTitle: "Key issues (Case Summary)",
    noun: "key issue (risk)",
    titleField: "title",
    fields: ["title", "severity", "status", "confidence", "description"],
    shownAs: { severity: RISK_SEVERITY_SHOWN_AS },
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
  {
    key: "todo",
    pane: "procedure",
    kind: "todo",
    paneTitle: "Procedure (to-dos and strategy steps)",
    noun: "to-do",
    titleField: "label",
    fields: ["label", "done", "notes"],
    createDefaults: { kind: "TODO" },
    createSchema: createProcedureItemSchema,
    updateSchema: updateProcedureItemSchema,
    list: (caseId) => ProceduralDeadlineRepo.listProcedureItems(caseId) as Promise<Row[]>,
    find: (caseId, id) => ProceduralDeadlineRepo.findProcedureItem(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => ProceduralDeadlineSvc.createItem(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => ProceduralDeadlineSvc.updateItem(caseId, id, userId, body as Any),
    model: "ProcedureItem",
  },
  {
    key: "theory",
    pane: "theories",
    kind: "theory",
    paneTitle: "Case Theories",
    noun: "theory",
    titleField: "title",
    fields: ["title", "thesis"],
    createSchema: createTheorySchema,
    updateSchema: updateTheorySchema,
    list: (caseId) => CaseTheoryRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => CaseTheoryRepo.findById(id, caseId) as Promise<Row | null>,
    create: (caseId, userId, body) => CaseTheorySvc.create(caseId, userId, body as Any),
    update: (caseId, id, userId, body) => CaseTheorySvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CaseTheorySvc.remove(caseId, id, userId),
    model: "CaseTheory",
    removal: {
      // The theory's delete also drops its diffs against other theories, which have no foreign key
      // to it. (The notes on its graph node come back with the node.)
      capture: async (caseId, row) => ({
        theoryDiffs: await prisma.theoryDiff.findMany({ where: { caseId, OR: [{ theoryAId: row.id }, { theoryBId: row.id }] } }),
      }),
      restore: async (_caseId, captured) => {
        const diffs = JSON.parse(JSON.stringify(captured.theoryDiffs ?? [])) as Record<string, unknown>[];
        if (diffs.length) await prisma.theoryDiff.createMany({ data: diffs as never, skipDuplicates: true });
      },
    },
  },
  theoryItemAdapter("theoryClaim", "claim", "statement", ["statement", "stance"], addTheoryClaimSchema, updateTheoryClaimSchema, "TheoryClaim", {
    find: (caseId, id) => CaseTheoryRepo.findClaim(id, caseId),
    list: (theory) => theory.claims,
    create: (caseId, theoryId, userId, body) => CaseTheorySvc.addClaim(caseId, theoryId, userId, body as Any),
    update: (caseId, theoryId, id, userId, body) => CaseTheorySvc.updateClaim(caseId, theoryId, id, userId, body as Any),
    remove: (caseId, theoryId, id, userId) => CaseTheorySvc.deleteClaim(caseId, theoryId, id, userId),
  }),
  theoryItemAdapter("theoryAssumption", "assumption", "statement", ["statement"], addTheoryAssumptionSchema, addTheoryAssumptionSchema, "TheoryAssumption", {
    find: (caseId, id) => CaseTheoryRepo.findAssumption(id, caseId),
    list: (theory) => theory.assumptions,
    create: (caseId, theoryId, userId, body) => CaseTheorySvc.addAssumption(caseId, theoryId, userId, String(body.statement)),
    update: (caseId, theoryId, id, userId, body) => CaseTheorySvc.updateAssumption(caseId, theoryId, id, userId, String(body.statement)),
    remove: (caseId, theoryId, id, userId) => CaseTheorySvc.deleteAssumption(caseId, theoryId, id, userId),
  }),
  theoryItemAdapter("theoryQuestion", "open question", "question", ["question"], addTheoryOpenQuestionSchema, addTheoryOpenQuestionSchema, "TheoryOpenQuestion", {
    find: (caseId, id) => CaseTheoryRepo.findOpenQuestion(id, caseId),
    list: (theory) => theory.openQuestions,
    create: (caseId, theoryId, userId, body) => CaseTheorySvc.addOpenQuestion(caseId, theoryId, userId, String(body.question)),
    update: (caseId, theoryId, id, userId, body) => CaseTheorySvc.updateOpenQuestion(caseId, theoryId, id, userId, String(body.question)),
    remove: (caseId, theoryId, id, userId) => CaseTheorySvc.deleteOpenQuestion(caseId, theoryId, id, userId),
  }),
  {
    key: "contradiction",
    pane: "evidence",
    kind: "contradiction",
    paneTitle: "Contradictions (Evidence & Timeline)",
    noun: "contradiction",
    titleField: "factKey",
    title: (row) => `${row.factKey}: ${row.leftValue} vs ${row.rightValue}`,
    fields: ["status", "resolutionNote"],
    updateSchema: updateContradictionSchema,
    list: (caseId) => EvidenceRepo.listContradictions(caseId) as Promise<Row[]>,
    find: (caseId, id) => EvidenceRepo.findContradiction(id, caseId) as Promise<Row | null>,
    update: (caseId, id, userId, body) => EvidenceIntelligenceSvc.updateContradiction(caseId, id, userId, body as Any),
    model: "EvidenceContradiction",
  },
  {
    key: "missingEvidence",
    pane: "evidence",
    kind: "missingEvidence",
    paneTitle: "Missing Evidence (Evidence & Timeline)",
    noun: "missing-evidence item",
    titleField: "label",
    fields: ["status", "resolutionNote"],
    // The pane marks a resolved gap "Obtained".
    shownAs: { status: { RESOLVED: "Obtained" } },
    updateSchema: updateMissingEvidenceSchema,
    list: (caseId) => MissingEvidenceRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => MissingEvidenceRepo.find(id, caseId) as Promise<Row | null>,
    update: (caseId, id, userId, body) => MissingEvidenceAiSvc.update(caseId, id, userId, body as Any),
    model: "CaseMissingEvidence",
  },
  {
    // One per case document, keyed by the document: a document nobody has rated yet shows the
    // pane's defaults, and the first edit creates its row.
    key: "evidenceRating",
    pane: "evidence",
    kind: "evidenceRating",
    paneTitle: "Evidence Matrix (Evidence & Timeline)",
    noun: "document's evidence rating",
    titleField: "name",
    fields: ["privilegeStatus", "hearsayCategory", "originalFile", "needsVerify", "notes"],
    updateSchema: upsertMatrixSchema,
    list: async (caseId) => {
      const [docs, matrix] = await Promise.all([DocumentRepo.listAllByCase(caseId), EvidenceRepo.listMatrix(caseId)]);
      return docs.map((d) => evidenceRatingRow(d, matrix.find((m) => m.documentId === d.id)));
    },
    find: async (caseId, id) => {
      const doc = (await DocumentRepo.listAllByCase(caseId)).find((d) => d.id === id);
      return doc ? evidenceRatingRow(doc, await EvidenceRepo.findMatrixItem(caseId, id)) : null;
    },
    update: (caseId, id, userId, body) => EvidenceIntelligenceSvc.upsertMatrix(caseId, userId, id, body as Any),
    model: "EvidenceMatrixItem",
    rowWhere: (caseId, id) => ({ caseId, documentId: id }),
  },
  {
    key: "crossExamQuestion",
    pane: "witnesses",
    kind: "crossExamQuestion",
    paneTitle: "Cross-examination questions (Witnesses)",
    noun: "cross-examination question",
    titleField: "question",
    fields: ["question", "topic", "purpose", "status"],
    updateSchema: updateCrossExamQuestionSchema,
    list: (caseId) => CrossExaminationRepo.listByCase(caseId) as Promise<Row[]>,
    find: (caseId, id) => CrossExaminationRepo.find(id, caseId) as Promise<Row | null>,
    update: (caseId, id, userId, body) => CrossExaminationSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CrossExaminationSvc.delete(caseId, id, userId),
    model: "CrossExamQuestion",
  },
  {
    key: "citation",
    pane: "law",
    kind: "citation",
    paneTitle: "Citation checks (Law & Precedent)",
    noun: "citation",
    titleField: "quotedText",
    title: (row) => String(row.citedReference || row.quotedText),
    fields: ["quotedText", "citedReference", "pinpoint"],
    updateSchema: updateCitationSchema,
    list: (caseId) => CitationCheckRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => CitationCheckRepo.findInCase(id, caseId) as Promise<Row | null>,
    update: (caseId, id, userId, body) => CitationCheckSvc.update(caseId, id, userId, body as Any),
    remove: (caseId, id, userId) => CitationCheckSvc.delete(caseId, id, userId),
    model: "CitationCheck",
  },
  {
    key: "decision",
    pane: "decisions",
    kind: "decision",
    paneTitle: "Decisions",
    noun: "decision",
    titleField: "anchor",
    fields: ["status", "disputeNote"],
    // The pane disputes a decision (with a note) or reactivates it; a superseded one stays so.
    updateSchema: Joi.object({
      status: Joi.string().valid("ACTIVE", "DISPUTED").required(),
      disputeNote: Joi.string().allow("", null).max(2000).optional(),
    }),
    list: (caseId) => DecisionRecordRepo.list(caseId) as Promise<Row[]>,
    find: (caseId, id) => DecisionRecordRepo.findById(id, caseId) as Promise<Row | null>,
    update: (caseId, id, userId, body) =>
      body.status === "DISPUTED"
        ? DecisionRecordSvc.dispute(caseId, id, userId, typeof body.disputeNote === "string" && body.disputeNote.trim() ? body.disputeNote : undefined)
        : DecisionRecordSvc.reactivate(caseId, id, userId),
    model: "DecisionRecord",
  },
  {
    key: "narrative",
    pane: "caseReconstruction",
    kind: "narrative",
    paneTitle: "Case Reconstruction",
    noun: "case narrative",
    titleField: "label",
    title: () => "Case narrative",
    fields: ["narrative", "narrativeCourt", "narrativeOpposing"],
    updateSchema: updateReconstructionSchema,
    list: async (caseId) => {
      const row = await CaseReconstructionRepo.get(caseId);
      return row ? [row as Row] : [];
    },
    find: async (caseId, id) => {
      const row = await CaseReconstructionRepo.get(caseId);
      return row && row.id === id ? (row as Row) : null;
    },
    update: (caseId, _id, userId, body) => CaseReconstructionSvc.update(caseId, userId, body as Any),
    model: "CaseReconstruction",
  },
  {
    // Every map edit is saved as a version, so Undo steps back the version Apply made — refused
    // once the map has moved on since.
    key: "mapPoint",
    pane: "mindMap",
    kind: "mapPoint",
    paneTitle: "Visual Strategy Map",
    noun: "map point",
    titleField: "label",
    fields: ["label", "description"],
    createSchema: Joi.object({ label: Joi.string().trim().min(1).max(120).required(), description: Joi.string().trim().allow("").max(2000).optional() }),
    updateSchema: Joi.object({ label: Joi.string().trim().min(1).max(120).optional(), description: Joi.string().trim().allow("").max(2000).optional() }).min(1),
    parent: "mapPoint",
    within: (row) => (typeof row.under === "string" ? row.under : null),
    list: async (caseId) => mapPoints(await CaseChangeReads.mindMap(caseId)),
    find: async (caseId, id) => mapPoints(await CaseChangeReads.mindMap(caseId)).find((p) => p.id === id) ?? null,
    create: async (caseId, userId, body, parentId) => {
      if (!parentId) throw new HttpError("Say which point of the map to add it under", 409);
      const description = typeof body.description === "string" && body.description ? body.description : undefined;
      const result = await CaseMindMapEditSvc.edit(caseId, userId, { op: "add", nodeId: parentId, label: String(body.label), ...(description && { description }) });
      return { id: result.editedNodeId, revision: result.version };
    },
    update: async (caseId, id, userId, body) => {
      const point = mapPoints(await CaseChangeReads.mindMap(caseId)).find((p) => p.id === id);
      if (!point) throw new HttpError("This map point has been removed", 409);
      const label = typeof body.label === "string" ? body.label : String(point.label);
      const description = typeof body.description === "string" ? body.description : (point.description as string | undefined);
      const result = await CaseMindMapEditSvc.edit(caseId, userId, { op: "rename", nodeId: id, label, ...(description !== undefined && { description }) });
      return { revision: result.version };
    },
    remove: async (caseId, id, userId) => ({ revision: (await CaseMindMapEditSvc.edit(caseId, userId, { op: "delete", nodeId: id })).version }),
    undoRevision: async (caseId, userId, revision) => {
      await CaseMindMapEditSvc.revert(caseId, userId, revision);
    },
  },
  {
    // The case's own details on the Case Summary. Its parties, client side and jurisdiction
    // region are left to the pane: each changes more than one field (the parties' own rows, or
    // the findings written for one side).
    key: "caseDetails",
    pane: "command",
    kind: "caseDetails",
    paneTitle: "Case details (Case Summary)",
    noun: "case's details",
    titleField: "caseName",
    fields: ["caseName", "actionType", "jurisdiction", "notes"],
    updateSchema: updateCaseSchema,
    list: async (caseId) => {
      const row = await CaseRepo.findDetailsForChatEdit(caseId);
      return row ? [row as Row] : [];
    },
    find: async (caseId, id) => (id === caseId ? ((await CaseRepo.findDetailsForChatEdit(caseId)) as Row | null) : null),
    update: async (caseId, _id, userId, body) => {
      const before = await CaseRepo.findDetailsForChatEdit(caseId);
      if (!before) throw new HttpError("Case not found", 404);
      const updated = await CaseSvc.update(caseId, { organizationId: before.organizationId, ownerId: before.userId }, userId, body as Any);
      await ManualEditLog.record(caseId, userId, {
        pane: "command",
        kind: "caseDetails",
        itemId: caseId,
        action: "edited",
        label: String((body.caseName as string | undefined) ?? before.caseName),
        changes: fieldChanges(before, body, { caseName: "value", actionType: "value", jurisdiction: "value", notes: "text" }),
      });
      return updated;
    },
    model: "Case",
  },
];

/** The rating row the evidence matrix shows for `doc`: its saved rating, or the pane's defaults. */
function evidenceRatingRow(doc: { id: string; name: string }, item: Record<string, unknown> | null | undefined): Row {
  const defaults = { privilegeStatus: "NONE", hearsayCategory: "NOT_APPLICABLE", originalFile: true, needsVerify: true, notes: null };
  return { ...defaults, ...(item ?? {}), id: doc.id, name: doc.name };
}

/** The map's points as rows, root left out (nothing is done to the root), parents first. */
function mapPoints(root: MindMapItem | null): Row[] {
  const out: Row[] = [];
  const walk = (node: MindMapItem, parentLabel: string | null) => {
    if (!node.isRoot) out.push({ id: node.id, label: node.label, description: node.description ?? null, depth: node.depth ?? null, under: parentLabel });
    for (const child of node.children ?? []) walk(child, node.isRoot ? null : node.label);
  };
  if (root) walk(root, null);
  return out;
}

type TheoryWithItems = Awaited<ReturnType<typeof CaseTheoryRepo.list>>[number];

/** A theory's claims, assumptions or open questions: added to a theory, found and changed through
 * the theory they belong to. */
function theoryItemAdapter(
  kind: "theoryClaim" | "theoryAssumption" | "theoryQuestion",
  noun: string,
  titleField: string,
  fields: string[],
  createSchema: Joi.ObjectSchema,
  updateSchema: Joi.ObjectSchema,
  model: Prisma.ModelName,
  io: {
    find(caseId: string, id: string): Promise<unknown>;
    list(theory: TheoryWithItems): unknown[];
    create(caseId: string, theoryId: string, userId: string, body: Record<string, unknown>): Promise<{ id: string }>;
    update(caseId: string, theoryId: string, id: string, userId: string, body: Record<string, unknown>): Promise<unknown>;
    remove(caseId: string, theoryId: string, id: string, userId: string): Promise<unknown>;
  },
): TerminalEditAdapter {
  const theoryOf = async (caseId: string, id: string) => {
    const row = (await io.find(caseId, id)) as Row | null;
    if (!row) throw new HttpError(`This ${noun} has been removed`, 409);
    return String(row.theoryId);
  };
  return {
    key: kind,
    pane: "theories",
    kind,
    paneTitle: "Case Theories",
    noun: `theory ${noun}`,
    titleField,
    fields,
    createSchema,
    updateSchema,
    parent: "theory",
    within: (row) => (typeof row.theory === "string" ? row.theory : null),
    list: async (caseId) => (await CaseTheoryRepo.list(caseId)).flatMap((t) => io.list(t).map((r) => ({ ...(r as Row), theory: t.title }))),
    find: (caseId, id) => io.find(caseId, id) as Promise<Row | null>,
    create: async (caseId, userId, body, parentId) => {
      if (!parentId) throw new HttpError("Say which theory to add it to", 409);
      return io.create(caseId, parentId, userId, body);
    },
    update: async (caseId, id, userId, body) => io.update(caseId, await theoryOf(caseId, id), id, userId, body),
    remove: async (caseId, id, userId) => io.remove(caseId, await theoryOf(caseId, id), id, userId),
    model,
    ...(kind === "theoryClaim" && {
      // A graph-linked claim mirrors itself as a Mind Map link, which its delete removes.
      removal: {
        capture: async (caseId, row) => ({ caseEdges: await CaseEdgeRepo.listByTheoryClaim(caseId, row.id) }),
        restore: async (_caseId, captured) => {
          await RemovalSnapshotSvc.restoreCaseEdges(JSON.parse(JSON.stringify(captured.caseEdges ?? [])));
        },
      },
    }),
  };
}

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
  const schema = mode === "create" ? adapter.createSchema : adapter.updateSchema;
  if (!schema) return [];
  const keys = (schema.describe().keys ?? {}) as Record<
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
      const options = narrowed ? values.filter((v) => narrowed.includes(v)) : values;
      const shown = adapter.shownAs?.[name];
      const shownAs = shown && Object.fromEntries(options.filter((o) => shown[o]).map((o) => [o, shown[o]]));
      return [{ name, kind: "enum", options, nullable, ...(shownAs && Object.keys(shownAs).length && { shownAs }) }];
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
