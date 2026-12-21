import type { CaseSnapshotResult } from "../services/case-snapshot.service";

/** Cap on the Terminal digest a case chat turn carries. It rides along with document grounding
 * (12,000 chars) and the rest of the turn, so it stays a summary of the panes, not a copy of them. */
export const TERMINAL_CHAT_DIGEST_MAX_CHARS = 8000;
/** Rows one pane may list before the rest are counted, so a busy pane can't crowd out the others. */
export const TERMINAL_CHAT_DIGEST_MAX_ROWS = 20;
/** Prose panes (Red Team, Case Reconstruction, the outlook's rationale) are excerpted to this. */
const PROSE_MAX_CHARS = 600;
const HEADER = "Legal Terminal — what each pane shows now:";

export type TerminalDigestSnapshot = Pick<
  CaseSnapshotResult,
  | "findings"
  | "risks"
  | "witnesses"
  | "evidence"
  | "missingEvidence"
  | "timeline"
  | "dates"
  | "procedure"
  | "decisions"
  | "theories"
  | "law"
  | "outlook"
  | "reconstruction"
  | "redTeamAssessment"
>;

const day = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString().slice(0, 10) : "undated");
const excerpt = (text: string | null | undefined, max = PROSE_MAX_CHARS) => {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
};
const join = (...parts: (string | null | undefined | false)[]) => parts.filter(Boolean).join(" — ");

/** One pane's block, titled as the Terminal shows it (PANEL_TITLES in ilovelawyer-app) so the
 * chat's jump-to-pane links match. Empty when the pane has nothing. */
function section(title: string, rows: string[]): string {
  if (!rows.length) return "";
  const shown = rows.slice(0, TERMINAL_CHAT_DIGEST_MAX_ROWS);
  const more = rows.length - shown.length;
  return [`${title}:`, ...shown.map((r) => `- ${r}`), ...(more > 0 ? [`- …and ${more} more`] : [])].join("\n");
}

/**
 * What every case chat turn tells chat-wonder about the Terminal: each pane's current items, so the
 * answer works from what the lawyer sees on screen, including their own edits. Panes are listed in
 * priority order; when the digest runs over `maxChars` the pane that crosses the line is cut on a
 * row boundary and the panes after it are named as left out, never silently dropped.
 *
 * Damages & Remedies is not here: every case turn already sends it as `case_damages`
 * (DamageClaimSvc.chatContext). Neither are the chat itself, the AI Reasoning trace or the mind map,
 * which has its own context (CaseMindMapSvc.lawyerChangesContext).
 */
export function formatTerminalDigest(snapshot: TerminalDigestSnapshot, maxChars = TERMINAL_CHAT_DIGEST_MAX_CHARS): string {
  const byCategory = (category: string) =>
    snapshot.findings
      .filter((f) => f.category === category)
      .map((f) => join(f.label, f.tag && `[${f.tag}]`, f.detail && excerpt(f.detail, 200)));
  const openFirst = <T extends { status: string }>(rows: T[], open: string) =>
    [...rows].sort((a, b) => Number(b.status === open) - Number(a.status === open));

  const sections: [string, string[]][] = [
    ["Legal Issues", byCategory("LEGAL_ISSUE")],
    ["Weaknesses", byCategory("WEAKNESS")],
    ["Strengths", byCategory("STRENGTH")],
    ["Attack Strategies", byCategory("ATTACK_STRATEGY")],
    ["Defense Strategies", byCategory("DEFENSE_STRATEGY")],
    ["Risks", openFirst(snapshot.risks, "OPEN").map((r) => join(r.title, `${r.severity}, ${r.status}`))],
    [
      "Witnesses",
      snapshot.witnesses.map((w) => join(w.name, w.role, w.status, w.calledBy && `called by ${w.calledBy}`, w.summary && excerpt(w.summary, 160))),
    ],
    [
      "Evidence & Timeline — contradictions",
      openFirst(snapshot.evidence.contradictions, "OPEN").map((c) => join(`${c.factKey}: "${c.leftValue}" vs "${c.rightValue}"`, c.status)),
    ],
    [
      "Evidence & Timeline — missing evidence",
      openFirst(snapshot.missingEvidence, "OPEN").map((m) => join(m.label, `${m.severity}, ${m.status}`)),
    ],
    ["Evidence & Timeline — key dates", snapshot.timeline.map((t) => join(day(t.occurredOn), t.title))],
    ["Timeline", snapshot.dates.map((d) => join(day(d.dateTime), d.title, d.status))],
    ["Case Strategy — deadlines", snapshot.procedure.deadlines.map((d) => join(d.label, `due ${day(d.computedDueDate)}`, d.status))],
    ["Case Strategy — plan and to-dos", snapshot.procedure.items.map((i) => join(`${i.kind}: ${i.label}`, i.done && "done", i.dueDate && `due ${day(i.dueDate)}`))],
    ["Decisions", snapshot.decisions.map((d) => join(d.anchor, excerpt((d.payload as { conclusion?: string } | null)?.conclusion, 200), d.status))],
    ["Theories", snapshot.theories.map((t) => join(t.title, t.status, excerpt(t.thesis, 200)))],
    [
      "Case Outlook",
      snapshot.outlook ? [join(`${snapshot.outlook.band} (${snapshot.outlook.confidence} confidence)`, excerpt(snapshot.outlook.rationale))] : [],
    ],
    ["Case Reconstruction", snapshot.reconstruction?.narrative ? [excerpt(snapshot.reconstruction.narrative)] : []],
    ["Red Team", snapshot.redTeamAssessment?.content ? [excerpt(snapshot.redTeamAssessment.content)] : []],
    ["Law & Precedent", snapshot.law.authorities.map((a) => join(a.title, a.citation, a.stance))],
  ];

  const blocks = sections.map(([title, rows]) => ({ title, text: section(title, rows) })).filter((b) => b.text);
  const kept: string[] = [];
  let used = HEADER.length;
  const sep = 2;
  for (let i = 0; i < blocks.length; i++) {
    if (used + sep + blocks[i].text.length <= maxChars) {
      kept.push(blocks[i].text);
      used += sep + blocks[i].text.length;
      continue;
    }
    // Room left for part of this pane: keep whole rows only.
    const lines = blocks[i].text.split("\n");
    const partial: string[] = [];
    let size = used + sep;
    for (const line of lines) {
      if (size + line.length + 1 > maxChars) break;
      partial.push(line);
      size += line.length + 1;
    }
    if (partial.length > 1) kept.push([...partial, "- …"].join("\n"));
    const omitted = blocks.slice(partial.length > 1 ? i + 1 : i).map((b) => b.title);
    if (omitted.length) kept.push(`(Left out for length: ${omitted.join(", ")}.)`);
    break;
  }
  return kept.length ? [HEADER, ...kept].join("\n\n") : "";
}
