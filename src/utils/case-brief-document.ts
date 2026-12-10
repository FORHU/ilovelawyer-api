import { FindingCategory } from "@prisma/client";
import { AI_FINDING_NOTE, AI_PROCEDURE_NOTE } from "../constants";
import type { CaseSnapshotResult } from "../services/case-snapshot.service";
import type { ReconstructionClaim } from "./case-reconstruction-claims-parse";
import type { RedTeamClaim } from "./red-team-claims-parse";
import { inlineToPlainText, markdownToBlocks, mergeRuns, parseInline, type InlineRun } from "./markdown-blocks";

export type { InlineRun } from "./markdown-blocks";

export interface BriefListItem {
  /** 0 for a top-level item, 1+ for nested items. */
  level: number;
  ordered: boolean;
  runs: InlineRun[];
}

/** heading1/heading2 are the brief's own section titles and fixed subheadings; heading3/heading4
 * are the AI text's own headings (see aiBlocks). Paragraphs and list items hold inline runs. */
export type BriefBlock =
  | { type: "heading1"; text: string }
  | { type: "heading2"; text: string }
  | { type: "heading3"; text: string }
  | { type: "heading4"; text: string }
  | { type: "paragraph"; runs: InlineRun[] }
  | { type: "list"; ordered: boolean; start: number; items: BriefListItem[] }
  | { type: "notGenerated"; reason?: string }
  | { type: "table"; headers: string[]; rows: string[][] };

export interface BriefSection {
  title: string;
  blocks: BriefBlock[];
}

export interface BriefDocument {
  cover: {
    caseName: string;
    actionType: string | null;
    jurisdiction: string | null;
    generatedAt: Date;
    lastRefreshedAt: Date | null;
  };
  sections: BriefSection[];
}

const HANGUL_RE = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7af\ud7b0-\ud7ff]/;

/** Whether a brief is a Korean one: a KR jurisdiction, or any Korean text in it. Decided once for
 * the whole document. The PDF then draws it in Pretendard, and both the PDF and the DOCX use the
 * upright face wherever italic would be: Hangul has no true italic, only a synthesized slant. */
export function usesKoreanFont(document: BriefDocument): boolean {
  const jurisdiction = document.cover.jurisdiction ?? "";
  return /^\s*kr\s*$|korea/i.test(jurisdiction) || HANGUL_RE.test(JSON.stringify(document));
}

const ATTRIBUTION_HEADERS = ["Statement", "Category", "Source"];

const FINDING_CATEGORY_LABELS: Record<FindingCategory, string> = {
  LEGAL_ISSUE: "Legal Issues",
  STRENGTH: "Strengths",
  WEAKNESS: "Weaknesses",
  ATTACK_STRATEGY: "Attack Strategies",
  DEFENSE_STRATEGY: "Defense Strategies",
};

const FINDING_CATEGORY_ORDER: FindingCategory[] = [
  "LEGAL_ISSUE",
  "STRENGTH",
  "WEAKNESS",
  "ATTACK_STRATEGY",
  "DEFENSE_STRATEGY",
];

function notGenerated(reason?: string): BriefBlock {
  return { type: "notGenerated", reason };
}

/** A paragraph of plain text — for text the brief writes itself, which holds no markdown. */
export function textParagraph(text: string): BriefBlock {
  return { type: "paragraph", runs: [{ text }] };
}

/** A paragraph is one flowing line of text in the brief: the model's single line breaks are soft. */
function softBreaks(runs: InlineRun[]): InlineRun[] {
  return runs.map((run) => ({ ...run, text: run.text.replace(/[ \t]*\n[ \t]*/g, " ") }));
}

/** AI-written markdown → brief blocks. The AI's headings map by relative depth inside this one text
 * — its shallowest heading is Heading 3, the next level Heading 4, anything deeper stays Heading 4
 * — so they always sit under the brief's own Heading 1 section titles and Heading 2 subheadings. */
export function aiBlocks(text: string): BriefBlock[] {
  const blocks = markdownToBlocks(text);
  const depths = blocks.flatMap((b) => (b.type === "heading" ? [b.depth] : []));
  const shallowest = depths.length ? Math.min(...depths) : 0;
  return blocks.map((block): BriefBlock => {
    switch (block.type) {
      case "heading":
        return { type: block.depth === shallowest ? "heading3" : "heading4", text: block.text };
      case "paragraph":
        return { type: "paragraph", runs: softBreaks(block.runs) };
      case "list":
        return {
          type: "list",
          ordered: block.ordered,
          start: block.start,
          items: block.items.map((item) => ({ level: item.level, ordered: item.ordered, runs: softBreaks(item.runs) })),
        };
      case "table":
        return { type: "table", headers: block.headers, rows: block.rows };
    }
  });
}

/** One line of AI text as runs, for a label or a gap. A leading list marker is dropped, since the
 * line already sits in its own paragraph or list item. */
function inlineRuns(text: string): InlineRun[] {
  return softBreaks(parseInline(text.trim().replace(/^([-*+]|\d{1,9}[.)])\s+/, "")));
}

/** A finding / strategy row: its label, then its notes after an em dash, then the AI tag. Notes
 * that are more than one paragraph (a list, several paragraphs) follow as their own blocks. */
function labelledBlocks(label: string, notes: string | null, tag: string): BriefBlock[] {
  const noteBlocks = notes ? aiBlocks(notes) : [];
  const inlineNotes = noteBlocks.length === 1 && noteBlocks[0]!.type === "paragraph" ? noteBlocks[0]!.runs : null;
  const runs: InlineRun[] = [...inlineRuns(label)];
  if (inlineNotes) runs.push({ text: " — " }, ...inlineNotes);
  if (tag) runs.push({ text: tag });
  const paragraph: BriefBlock = { type: "paragraph", runs: mergeRuns(runs) };
  return inlineNotes || noteBlocks.length === 0 ? [paragraph] : [paragraph, ...noteBlocks];
}

/** AI-written table cells are plain text: emphasis markers dropped, citation anchors reduced to
 * their label. Names the system holds (document names, source labels, authority titles) are
 * printed as stored. */
const cell = (text: string) => inlineToPlainText(text);

/** `reconstruction.claims`/`redTeamAssessment.claims` are `Prisma.JsonValue` at the type level —
 * never trust the shape blindly, since a hand-edited narrative (see CaseReconstructionRepo)
 * clears claims to null, and a malformed row should degrade to being skipped, not crash the
 * export. */
function isAttributionClaim(row: unknown): row is ReconstructionClaim | RedTeamClaim {
  if (!row || typeof row !== "object") return false;
  const r = row as Record<string, unknown>;
  return (
    typeof r.text === "string" &&
    (r.category === "GROUNDED" || r.category === "INFERENCE" || r.category === "UNSUPPORTED") &&
    (r.sourceLabel === null || typeof r.sourceLabel === "string")
  );
}

function attributionRows(claims: unknown): string[][] | null {
  if (!Array.isArray(claims)) return null;
  const rows = claims
    .filter(isAttributionClaim)
    .map((c) => [cell(c.text), c.category, c.sourceLabel ?? "—"]);
  return rows.length > 0 ? rows : null;
}

/** Trailing "(AI — grounded in: …)" tag for an AI-authored row grounded in a specific document.
 * Manual rows, and AI rows the model didn't attribute to a document, get no tag at all — this is
 * the AI-vs-manual distinction the ticket asks to keep, without inventing a "manual" label. */
function aiTag(notes: string | null, aiMarker: string, sourceLabel: string | null): string {
  if (notes !== aiMarker || !sourceLabel) return "";
  return ` (AI — grounded in: ${sourceLabel})`;
}

export function buildBriefDocument(snapshot: CaseSnapshotResult): BriefDocument {
  const sections: BriefSection[] = [];

  const reconstruction = snapshot.reconstruction;

  // Facts (General register)
  {
    const narrative = reconstruction?.narrative?.trim();
    sections.push({
      title: "Facts",
      blocks: narrative ? aiBlocks(narrative) : [notGenerated()],
    });
  }

  // For the Court / From the Other Side
  {
    const court = reconstruction?.narrativeCourt?.trim();
    const opposing = reconstruction?.narrativeOpposing?.trim();
    sections.push({
      title: "For the Court / From the Other Side",
      blocks: [
        { type: "heading2", text: "For the Court" },
        ...(court ? aiBlocks(court) : [notGenerated()]),
        { type: "heading2", text: "From the Other Side" },
        ...(opposing ? aiBlocks(opposing) : [notGenerated()]),
      ],
    });
  }

  // Gaps + Attribution table (one section, per the plan — a gap list plus the reconstruction's
  // sentence-level GROUNDED/INFERENCE/UNSUPPORTED attribution, not "Claims" — see CONTEXT.md).
  {
    // Each gap is one bullet; a gap the model already wrote as "- …" loses its own marker.
    const gaps = (reconstruction?.gaps ?? []).filter((g) => g.trim());
    const gapBlocks: BriefBlock[] =
      gaps.length > 0
        ? [
            {
              type: "list",
              ordered: false,
              start: 1,
              items: gaps.map((g) => ({ level: 0, ordered: false, runs: inlineRuns(g) })),
            },
          ]
        : [notGenerated()];

    const rows = attributionRows(reconstruction?.claims);
    const attributionBlocks: BriefBlock[] = rows
      ? [{ type: "table", headers: ATTRIBUTION_HEADERS, rows }]
      : [notGenerated()];

    sections.push({
      title: "Gaps & Attribution",
      blocks: [
        { type: "heading2", text: "Gaps" },
        ...gapBlocks,
        { type: "heading2", text: "Attribution" },
        ...attributionBlocks,
      ],
    });
  }

  // Issues / Strengths / Weaknesses / Attack / Defense
  {
    const findingsByCategory = new Map<FindingCategory, typeof snapshot.findings>();
    for (const category of FINDING_CATEGORY_ORDER) findingsByCategory.set(category, []);
    for (const finding of snapshot.findings) {
      findingsByCategory.get(finding.category)?.push(finding);
    }

    const blocks: BriefBlock[] = [];
    for (const category of FINDING_CATEGORY_ORDER) {
      blocks.push({ type: "heading2", text: FINDING_CATEGORY_LABELS[category] });
      const items = findingsByCategory.get(category) ?? [];
      if (items.length === 0) {
        blocks.push(notGenerated());
        continue;
      }
      for (const item of items) {
        const tag = aiTag(item.notes, AI_FINDING_NOTE, item.sourceLabel);
        const notes = item.notes && item.notes !== AI_FINDING_NOTE ? item.notes : null;
        blocks.push(...labelledBlocks(item.label, notes, tag));
      }
    }

    sections.push({ title: "Issues, Strengths, Weaknesses, Attack & Defense", blocks });
  }

  // Recommended Approach (STRATEGY)
  {
    const strategyItems = snapshot.procedure.items.filter((i) => i.kind.trim().toUpperCase() === "STRATEGY");
    const blocks: BriefBlock[] =
      strategyItems.length === 0
        ? [notGenerated()]
        : strategyItems.flatMap((item) => {
            const tag = aiTag(item.notes, AI_PROCEDURE_NOTE, item.sourceLabel);
            const notes = item.notes && item.notes !== AI_PROCEDURE_NOTE ? item.notes : null;
            return labelledBlocks(item.label, notes, tag);
          });

    sections.push({ title: "Recommended Approach", blocks });
  }

  // Red Team memo + Attribution table
  {
    const redTeam = snapshot.redTeamAssessment;
    const content = redTeam?.content?.trim();
    const rows = attributionRows(redTeam?.claims);
    const blocks: BriefBlock[] = content
      ? [
          ...aiBlocks(content),
          { type: "heading2", text: "Attribution" },
          rows ? { type: "table", headers: ATTRIBUTION_HEADERS, rows } : notGenerated(),
        ]
      : [notGenerated()];

    sections.push({ title: "Red Team", blocks });
  }

  // Contradictions
  {
    const documentNameById = new Map(snapshot.documents.map((d) => [d.id, d.name]));
    const contradictions = snapshot.evidence.contradictions;
    const blocks: BriefBlock[] =
      contradictions.length === 0
        ? [notGenerated()]
        : [
            {
              type: "table",
              headers: ["Fact", "Document A", "Value A", "Document B", "Value B", "Confidence"],
              rows: contradictions.map((c) => [
                cell(c.factKey),
                documentNameById.get(c.leftDocumentId) ?? c.leftDocumentId,
                cell(c.leftValue),
                documentNameById.get(c.rightDocumentId) ?? c.rightDocumentId,
                cell(c.rightValue),
                c.confidence.toFixed(2),
              ]),
            },
          ];

    sections.push({ title: "Contradictions", blocks });
  }

  // Citation checks
  {
    const citations = snapshot.law.citations;
    const blocks: BriefBlock[] =
      citations.length === 0
        ? [notGenerated()]
        : [
            {
              type: "table",
              headers: ["Quoted Text", "Cited Reference", "Status", "Resolved Authority"],
              rows: citations.map((c) => [
                cell(c.quotedText),
                c.citedReference ? cell(c.citedReference) : "—",
                c.status,
                c.resolvedAuthority?.title ?? "Unresolved",
              ]),
            },
          ];

    sections.push({ title: "Citation Checks", blocks });
  }

  // Exhibit list — only documents explicitly marked isExhibit, never every uploaded document.
  {
    const exhibits = snapshot.documents.filter((d) => d.isExhibit);
    const blocks: BriefBlock[] =
      exhibits.length === 0
        ? [notGenerated("No documents marked as exhibits.")]
        : [
            {
              type: "table",
              headers: ["Document", "Status"],
              rows: exhibits.map((d) => [d.name, d.ragStatus]),
            },
          ];

    sections.push({ title: "Exhibit List", blocks });
  }

  return {
    cover: {
      caseName: snapshot.case.caseName,
      actionType: snapshot.case.actionType,
      jurisdiction: snapshot.case.jurisdiction,
      generatedAt: new Date(),
      lastRefreshedAt: snapshot.lastRefreshedAt,
    },
    sections,
  };
}
