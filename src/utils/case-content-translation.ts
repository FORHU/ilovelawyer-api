import type { TranslationLanguage } from "./intake-translation";
import { languageOf } from "./client-questions-plan";
import { parseStoredFactors, recomputeFromStored, type StoredFactors } from "./witness-recompute";

export type { TranslationLanguage };

/** What a line is shown as. Returns the line itself when there is nothing to show instead. */
export type LineTranslator = (line: string) => string;

/** Set on a row whose fields were translated: each such field as it is saved. An edit box opens on
 * this, never on the translation, so saving an edit can't replace the lawyer's text with it. */
export type OriginalText = Record<string, string | string[]>;

type Row = Record<string, unknown>;

/** Whether `line` is prose in the other language: the only lines that are translated. */
export function needsTranslation(line: string, language: TranslationLanguage): boolean {
  return /\p{L}/u.test(line) && (languageOf(line) === "ko") !== (language === "ko");
}

const isRow = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, tr: LineTranslator) => (typeof value === "string" && value ? tr(value) : value);
const list = <T>(value: unknown, each: (item: T) => T): unknown => (Array.isArray(value) ? (value as T[]).map(each) : value);

/** `row` with `keys` (its own text fields, a string or a list of them) shown through `tr`. What changed is kept
 * in `originalText`. */
function fields<T>(row: T, keys: readonly string[], tr: LineTranslator): T {
  if (!isRow(row)) return row;
  const out: Row = { ...row };
  const original: OriginalText = {};
  for (const key of keys) {
    const value = row[key];
    if (typeof value === "string" && value) {
      const shown = tr(value);
      if (shown !== value) { out[key] = shown; original[key] = value; }
    } else if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
      const shown = (value as string[]).map((v) => (v ? tr(v) : v));
      if (shown.some((v, i) => v !== value[i])) { out[key] = shown; original[key] = value as string[]; }
    }
  }
  if (Object.keys(original).length) out.originalText = { ...(isRow(row.originalText) ? row.originalText : {}), ...original };
  return out as unknown as T;
}

/** A row of a JSON column: translated in place, with no originals (nothing edits these one by one). */
function nested<T>(row: T, keys: readonly string[], tr: LineTranslator): T {
  if (!isRow(row)) return row;
  const out: Row = { ...row };
  for (const key of keys) if (key in row) out[key] = Array.isArray(row[key]) ? list<string>(row[key], (v) => text(v, tr) as string) : text(row[key], tr);
  return out as unknown as T;
}

/** The witness's scoring texts. The app's own sentences (what's needed, the rubric's questions and
 * answers, why a score is provisional) are rebuilt in `language` from the saved answers, so they read
 * as the app writes them there; only what the AI wrote (its next steps and reasons) goes through `tr`.
 * The score and its parts are the saved ones. */
function witnessFactors(row: Row, language: TranslationLanguage, tr: LineTranslator): unknown {
  const stored = parseStoredFactors(row.aiFactors);
  if (!stored) return row.aiFactors;
  let shown: StoredFactors = stored;
  try {
    const rebuilt = recomputeFromStored(stored, row.factorOverrides, row.statementReceived === true, language).aiFactors;
    // Only when it lists the same items, so a language never shows a different list.
    const sameNeeds = (rebuilt.needs ?? []).map((n) => n.key).join() === (stored.needs ?? []).map((n) => n.key).join();
    if (sameNeeds) {
      shown = {
        ...stored,
        needs: rebuilt.needs,
        insufficientReason: rebuilt.insufficientReason,
        ...(stored.overrideList && { overrideList: rebuilt.overrideList }),
        ...(stored.factorView && { factorView: rebuilt.factorView }),
      };
    }
  } catch {
    // Rows from an older rubric: shown as saved, translated line by line below.
  }
  return {
    ...shown,
    needs: list<Row>(shown.needs, (n) => nested(n, ["text"], tr)),
    insufficientReason: text(shown.insufficientReason, tr),
    ...(shown.aiNeeds && { aiNeeds: Object.fromEntries(Object.entries(shown.aiNeeds).map(([k, v]) => [k, text(v, tr)])) }),
  };
}

function witness(row: unknown, language: TranslationLanguage, tr: LineTranslator): unknown {
  if (!isRow(row)) return row;
  const ai = row.source === "AI" ? fields(row, ["role", "summary"], tr) : row;
  return {
    ...ai,
    ...("aiRationale" in row && { aiRationale: list<Row>(row.aiRationale, (r) => nested(r, ["text"], tr)) }),
    ...("aiFactors" in row && { aiFactors: witnessFactors(row, language, tr) }),
  };
}

function reconstruction(row: unknown, tr: LineTranslator): unknown {
  if (!isRow(row)) return row;
  // A narrative the lawyer edited is shown as they wrote it.
  const narratives = row.narrativeEditedAt ? row : fields(row, ["narrative", "narrativeCourt", "narrativeOpposing"], tr);
  return {
    ...fields(narratives, ["gaps"], tr),
    ...("scenes" in row && { scenes: list<Row>(row.scenes, (scene) => ({
      ...nested(scene, ["time", "location", "action", "unresolved"], tr),
      ...(Array.isArray(scene?.dialogue) && { dialogue: list<Row>(scene.dialogue, (d) => nested(d, ["line"], tr)) }),
    })) }),
  };
}

function redTeam(row: unknown, tr: LineTranslator): unknown {
  if (!isRow(row)) return row;
  const args = row.arguments;
  return {
    ...fields(row, ["content"], tr),
    ...(isRow(args) && { arguments: { ...args, arguments: list<Row>(args.arguments, (a) => ({ ...nested(a, ["title", "gist", "reasoning"], tr), source: nested(a?.source, ["label"], tr) })) } }),
  };
}

function theory(row: unknown, tr: LineTranslator): unknown {
  if (!isRow(row)) return row;
  return {
    ...fields(row, ["title", "thesis"], tr),
    ...("claims" in row && { claims: list<Row>(row.claims, (c) => fields(c, ["statement"], tr)) }),
    ...("assumptions" in row && { assumptions: list<Row>(row.assumptions, (a) => fields(a, ["statement"], tr)) }),
    ...("openQuestions" in row && { openQuestions: list<Row>(row.openQuestions, (q) => fields(q, ["question"], tr)) }),
  };
}

const finding = (row: Row, tr: LineTranslator) => (row?.lawyerEditedAt ? row : fields(row, ["label", "detail"], tr));
const missing = (row: Row, tr: LineTranslator) => (row?.lawyerEditedAt ? row : fields(row, ["label", "detail", "suggestedSource"], tr));
const timelineEvent = (row: Row, tr: LineTranslator) => (row?.source === "AI" ? fields(row, ["title", "description"], tr) : row);
const risk = (row: Row, tr: LineTranslator) => fields(row, ["title", "description"], tr);

/** The case's AI-written text in the Terminal's snapshot (CaseSnapshotSvc.get), each line shown
 * through `tr`. Ids, scores, sources, dates, order and the number of items never change; names,
 * file names and quotes from evidence aren't touched. Text a lawyer typed or edited is left as it is
 * where the row says so (lawyerEditedAt, narrativeEditedAt, a MANUAL source). */
export function mapCaseContent<T>(snapshot: T, language: TranslationLanguage, tr: LineTranslator): T {
  if (!isRow(snapshot)) return snapshot;
  const s = snapshot;
  const outlook = isRow(s.outlook)
    ? { ...fields(s.outlook, ["rationale"], tr), drivers: list<Row>(s.outlook.drivers, (d) => nested(d, ["label"], tr)) }
    : s.outlook;
  const events = isRow(s.reconstructionEvents)
    ? { ...s.reconstructionEvents, events: list<Row>(s.reconstructionEvents.events, (e) => nested(e, ["proposition", "statusNote"], tr)) }
    : s.reconstructionEvents;
  const out: Row = {
    ...s,
    outlook,
    findings: list<Row>(s.findings, (f) => finding(f, tr)),
    witnesses: list<Row>(s.witnesses, (w) => witness(w, language, tr) as Row),
    damages: list<Row>(s.damages, (d) => (d?.source === "AI" ? fields(d, ["title", "description", "amountNote"], tr) : d)),
    missingEvidence: list<Row>(s.missingEvidence, (m) => missing(m, tr)),
    timeline: list<Row>(s.timeline, (t) => timelineEvent(t, tr)),
    risks: list<Row>(s.risks, (r) => risk(r, tr)),
    fatalRisks: list<Row>(s.fatalRisks, (r) => risk(r, tr)),
    nextDate: isRow(s.nextDate) && (s.nextDate.source === undefined || s.nextDate.source === "AI") ? fields(s.nextDate, ["title", "description"], tr) : s.nextDate,
    reconstruction: reconstruction(s.reconstruction, tr),
    reconstructionEvents: events,
    redTeamAssessment: redTeam(s.redTeamAssessment, tr),
    theories: list<Row>(s.theories, (t) => theory(t, tr) as Row),
  };
  // Keys the snapshot didn't have stay absent.
  for (const key of Object.keys(out)) if (!(key in s)) delete out[key];
  return out as unknown as T;
}

/** The lines of `snapshot` that aren't in `language`, each once. */
export function linesToTranslate(snapshot: unknown, language: TranslationLanguage): string[] {
  const lines = new Set<string>();
  mapCaseContent(snapshot, language, (line) => {
    if (needsTranslation(line, language)) lines.add(line);
    return line;
  });
  return [...lines];
}

/** A node of GET /graph-view, which the Witnesses, Legal Issues and timeline panes read in place of
 * the snapshot: the same rows, so each is shown as the snapshot shows it, and its label with it. */
type GraphNode = { type: string; label: string; data: Record<string, unknown> };

function graphNode<T extends GraphNode>(node: T, language: TranslationLanguage, tr: LineTranslator): T {
  if (!isRow(node.data)) return node;
  if (node.type === "WITNESS") return { ...node, data: witness(node.data, language, tr) as Row };
  const data = node.type === "FINDING" ? finding(node.data, tr) : node.type === "TIMELINE_EVENT" ? timelineEvent(node.data, tr) : null;
  if (!data) return node;
  // The label is the row's own headline (a finding's label, an event's title) unless it fell back to a placeholder.
  const key = node.type === "FINDING" ? "label" : "title";
  const label = node.label === node.data[key] && typeof data[key] === "string" ? (data[key] as string) : node.label;
  return { ...node, data, label };
}

/** `view` (CaseGraphViewSvc.get) with its nodes' AI-written text shown through `tr`. Edges, ids and
 * order are the saved ones. */
export function mapGraphView<T extends { nodes: GraphNode[] }>(view: T, language: TranslationLanguage, tr: LineTranslator): T {
  return { ...view, nodes: view.nodes.map((node) => graphNode(node, language, tr)) };
}
