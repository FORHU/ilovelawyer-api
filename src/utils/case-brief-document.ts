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

export type BriefLanguage = "en" | "ko";

export interface BriefDocument {
  /** Language of the brief's own words (titles, headers, cover, footer). Absent means English. */
  language?: BriefLanguage;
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

/** Every word the brief writes itself, per language. The AI's own text is already in the case's
 * language; without these a Korean brief came out with English headings around Korean prose. */
export const BRIEF_LABELS = {
  en: {
    facts: "Facts",
    courtAndOpposing: "For the Court / From the Other Side",
    forTheCourt: "For the Court",
    fromTheOtherSide: "From the Other Side",
    gapsAndAttribution: "Gaps & Attribution",
    gaps: "Gaps",
    attribution: "Attribution",
    findings: "Issues, Strengths, Weaknesses, Attack & Defense",
    recommendedApproach: "Recommended Approach",
    redTeam: "Red Team",
    contradictions: "Contradictions",
    citationChecks: "Citation Checks",
    exhibitList: "Exhibit List",
    attributionHeaders: ["Statement", "Category", "Source"],
    contradictionHeaders: ["Fact", "Document A", "Value A", "Document B", "Value B", "Confidence"],
    citationHeaders: ["Quoted Text", "Cited Reference", "Status", "Resolved Authority"],
    exhibitHeaders: ["Document", "Status"],
    unresolved: "Unresolved",
    noExhibits: "No documents marked as exhibits.",
    notGenerated: "Not generated.",
    aiGroundedIn: (source: string) => ` (AI — grounded in: ${source})`,
    actionType: "Action Type",
    jurisdiction: "Jurisdiction",
    generated: "Generated",
    lastRefreshed: "Last Refreshed",
    tableOfContents: "Table of Contents",
    disclaimer: "AI-assisted draft — counsel must review.",
    fileSuffix: "case-brief",
    findingCategories: {
      LEGAL_ISSUE: "Legal Issues",
      STRENGTH: "Strengths",
      WEAKNESS: "Weaknesses",
      ATTACK_STRATEGY: "Attack Strategies",
      DEFENSE_STRATEGY: "Defense Strategies",
    } as Record<FindingCategory, string>,
    claimCategories: { GROUNDED: "GROUNDED", INFERENCE: "INFERENCE", UNSUPPORTED: "UNSUPPORTED" } as Record<string, string>,
    citationStatuses: {} as Record<string, string>,
    ragStatuses: {} as Record<string, string>,
    factKeys: {} as Record<string, string>,
  },
  ko: {
    facts: "사실관계",
    courtAndOpposing: "법원 제출용 / 상대방 관점",
    forTheCourt: "법원 제출용",
    fromTheOtherSide: "상대방 관점",
    gapsAndAttribution: "공백 및 근거",
    gaps: "공백",
    attribution: "근거",
    findings: "쟁점, 강점, 약점, 공격 및 방어",
    recommendedApproach: "권장 전략",
    redTeam: "레드팀",
    contradictions: "모순",
    citationChecks: "인용 검증",
    exhibitList: "증거 목록",
    attributionHeaders: ["진술", "분류", "출처"],
    contradictionHeaders: ["사실", "문서 A", "값 A", "문서 B", "값 B", "신뢰도"],
    citationHeaders: ["인용문", "인용 출처", "상태", "확인된 법령·판례"],
    exhibitHeaders: ["문서", "상태"],
    unresolved: "확인되지 않음",
    noExhibits: "증거로 지정된 문서가 없습니다.",
    notGenerated: "생성되지 않았습니다.",
    aiGroundedIn: (source: string) => ` (AI — 근거: ${source})`,
    actionType: "사건 유형",
    jurisdiction: "관할",
    generated: "생성일",
    lastRefreshed: "최근 갱신일",
    tableOfContents: "목차",
    disclaimer: "AI 보조 초안 — 변호사의 검토가 필요합니다.",
    fileSuffix: "사건개요서",
    findingCategories: {
      LEGAL_ISSUE: "법적 쟁점",
      STRENGTH: "강점",
      WEAKNESS: "약점",
      ATTACK_STRATEGY: "공격 전략",
      DEFENSE_STRATEGY: "방어 전략",
    } as Record<FindingCategory, string>,
    claimCategories: { GROUNDED: "사건 데이터에 근거함", INFERENCE: "AI 추론", UNSUPPORTED: "근거 없음" } as Record<string, string>,
    citationStatuses: { VALID: "유효", INVALID: "무효", UNVERIFIED: "미확인", ADVERSE: "불리" } as Record<string, string>,
    ragStatuses: { PENDING: "처리 중", READY: "준비됨", FAILED: "실패" } as Record<string, string>,
    factKeys: {
      purchase_price: "매매대금",
      contract_amount: "계약 금액",
      damages_claimed: "청구 손해액",
      deposit_amount: "보증금",
      incident_date: "사건 발생일",
      contract_date: "계약일",
      filing_date: "제출일",
      party_plaintiff: "원고",
      party_defendant: "피고",
      other: "기타",
    } as Record<string, string>,
  },
};

export type BriefLabels = (typeof BRIEF_LABELS)["en"];

export function briefLabels(language: BriefLanguage | undefined): BriefLabels {
  return BRIEF_LABELS[language ?? "en"];
}

/** Download name: the case name with letters of any script kept (a Korean title used to come out
 * as just "v", every Hangul character dropped), then the brief's own word for itself. */
export function briefFilename(caseName: string, language: BriefLanguage | undefined, format: string): string {
  const slug = caseName.trim().replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "") || "case";
  return `${slug}-${briefLabels(language).fileSuffix}.${format}`;
}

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

function attributionRows(claims: unknown, labels: BriefLabels): string[][] | null {
  if (!Array.isArray(claims)) return null;
  const rows = claims
    .filter(isAttributionClaim)
    .map((c) => [cell(c.text), labels.claimCategories[c.category] ?? c.category, c.sourceLabel ?? "—"]);
  return rows.length > 0 ? rows : null;
}

/** Trailing "(AI — grounded in: …)" tag for an AI-authored row grounded in a specific document.
 * Manual rows, and AI rows the model didn't attribute to a document, get no tag at all — this is
 * the AI-vs-manual distinction the ticket asks to keep, without inventing a "manual" label. */
function aiTag(notes: string | null, aiMarker: string, sourceLabel: string | null, labels: BriefLabels): string {
  if (notes !== aiMarker || !sourceLabel) return "";
  return labels.aiGroundedIn(sourceLabel);
}

export function buildBriefDocument(snapshot: CaseSnapshotResult, language: BriefLanguage = "en"): BriefDocument {
  const sections: BriefSection[] = [];
  const labels = briefLabels(language);
  // An English brief leaves the reason out, as before; the renderers then print "Not generated."
  const ng = () => notGenerated(language === "en" ? undefined : labels.notGenerated);

  const reconstruction = snapshot.reconstruction;

  // Facts (General register)
  {
    const narrative = reconstruction?.narrative?.trim();
    sections.push({
      title: labels.facts,
      blocks: narrative ? aiBlocks(narrative) : [ng()],
    });
  }

  // For the Court / From the Other Side
  {
    const court = reconstruction?.narrativeCourt?.trim();
    const opposing = reconstruction?.narrativeOpposing?.trim();
    sections.push({
      title: labels.courtAndOpposing,
      blocks: [
        { type: "heading2", text: labels.forTheCourt },
        ...(court ? aiBlocks(court) : [ng()]),
        { type: "heading2", text: labels.fromTheOtherSide },
        ...(opposing ? aiBlocks(opposing) : [ng()]),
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
        : [ng()];

    const rows = attributionRows(reconstruction?.claims, labels);
    const attributionBlocks: BriefBlock[] = rows
      ? [{ type: "table", headers: labels.attributionHeaders, rows }]
      : [ng()];

    sections.push({
      title: labels.gapsAndAttribution,
      blocks: [
        { type: "heading2", text: labels.gaps },
        ...gapBlocks,
        { type: "heading2", text: labels.attribution },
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
      blocks.push({ type: "heading2", text: labels.findingCategories[category] });
      const items = findingsByCategory.get(category) ?? [];
      if (items.length === 0) {
        blocks.push(ng());
        continue;
      }
      for (const item of items) {
        const tag = aiTag(item.notes, AI_FINDING_NOTE, item.sourceLabel, labels);
        const notes = item.notes && item.notes !== AI_FINDING_NOTE ? item.notes : null;
        blocks.push(...labelledBlocks(item.label, notes, tag));
      }
    }

    sections.push({ title: labels.findings, blocks });
  }

  // Recommended Approach (STRATEGY)
  {
    const strategyItems = snapshot.procedure.items.filter((i) => i.kind.trim().toUpperCase() === "STRATEGY");
    const blocks: BriefBlock[] =
      strategyItems.length === 0
        ? [ng()]
        : strategyItems.flatMap((item) => {
            const tag = aiTag(item.notes, AI_PROCEDURE_NOTE, item.sourceLabel, labels);
            const notes = item.notes && item.notes !== AI_PROCEDURE_NOTE ? item.notes : null;
            return labelledBlocks(item.label, notes, tag);
          });

    sections.push({ title: labels.recommendedApproach, blocks });
  }

  // Red Team memo + Attribution table
  {
    const redTeam = snapshot.redTeamAssessment;
    const content = redTeam?.content?.trim();
    const rows = attributionRows(redTeam?.claims, labels);
    const blocks: BriefBlock[] = content
      ? [
          ...aiBlocks(content),
          { type: "heading2", text: labels.attribution },
          rows ? { type: "table", headers: labels.attributionHeaders, rows } : ng(),
        ]
      : [ng()];

    sections.push({ title: labels.redTeam, blocks });
  }

  // Contradictions
  {
    const documentNameById = new Map(snapshot.documents.map((d) => [d.id, d.name]));
    const contradictions = snapshot.evidence.contradictions;
    const blocks: BriefBlock[] =
      contradictions.length === 0
        ? [ng()]
        : [
            {
              type: "table",
              headers: labels.contradictionHeaders,
              rows: contradictions.map((c) => [
                labels.factKeys[c.factKey] ?? cell(c.factKey),
                documentNameById.get(c.leftDocumentId) ?? c.leftDocumentId,
                cell(c.leftValue),
                documentNameById.get(c.rightDocumentId) ?? c.rightDocumentId,
                cell(c.rightValue),
                c.confidence.toFixed(2),
              ]),
            },
          ];

    sections.push({ title: labels.contradictions, blocks });
  }

  // Citation checks
  {
    const citations = snapshot.law.citations;
    const blocks: BriefBlock[] =
      citations.length === 0
        ? [ng()]
        : [
            {
              type: "table",
              headers: labels.citationHeaders,
              rows: citations.map((c) => [
                cell(c.quotedText),
                c.citedReference ? cell(c.citedReference) : "—",
                labels.citationStatuses[c.status] ?? c.status,
                c.resolvedAuthority?.title ?? labels.unresolved,
              ]),
            },
          ];

    sections.push({ title: labels.citationChecks, blocks });
  }

  // Exhibit list — only documents explicitly marked isExhibit, never every uploaded document.
  {
    const exhibits = snapshot.documents.filter((d) => d.isExhibit);
    const blocks: BriefBlock[] =
      exhibits.length === 0
        ? [notGenerated(labels.noExhibits)]
        : [
            {
              type: "table",
              headers: labels.exhibitHeaders,
              rows: exhibits.map((d) => [d.name, labels.ragStatuses[d.ragStatus] ?? d.ragStatus]),
            },
          ];

    sections.push({ title: labels.exhibitList, blocks });
  }

  return {
    language,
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
