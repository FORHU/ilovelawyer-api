import {
  Document,
  Paragraph,
  TextRun,
  HeadingLevel,
  Table,
  TableRow,
  TableCell,
  Packer,
  Footer,
  TableOfContents,
  WidthType,
  PageBreak,
  ExternalHyperlink,
  LevelFormat,
  AlignmentType,
  type ILevelsOptions,
  type INumberingOptions,
  type ParagraphChild,
} from "docx";
import type { BriefBlock, BriefDocument, BriefListItem, InlineRun } from "./case-brief-document";

const DISCLAIMER = "AI-assisted draft — counsel must review.";

function formatDate(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "—";
}

/** Statement / Category / Source tables get a wider Statement column — equal thirds cramp the
 * long text column while leaving Category (a single word) mostly empty. Mirrors columnWidths()
 * in case-brief-pdf-renderer.ts, same policy for both output formats. Any other table keeps
 * equal widths. */
function columnWidthPercentages(headers: string[]): number[] {
  const isAttribution = headers.join("|") === "Statement|Category|Source";
  const weights = isAttribution ? [0.5, 0.15, 0.35] : headers.map(() => 1 / headers.length);
  return weights.map((w) => w * 100);
}

function tableFromBlock(block: Extract<BriefBlock, { type: "table" }>): Table {
  const widths = columnWidthPercentages(block.headers);

  const headerRow = new TableRow({
    children: block.headers.map(
      (h, i) =>
        new TableCell({
          width: { size: widths[i]!, type: WidthType.PERCENTAGE },
          children: [new Paragraph({ children: [new TextRun({ text: h, bold: true })] })],
        }),
    ),
  });

  const dataRows = block.rows.map(
    (row) =>
      new TableRow({
        children: row.map(
          (cell, i) =>
            new TableCell({
              width: { size: widths[i]!, type: WidthType.PERCENTAGE },
              children: [new Paragraph({ text: cell })],
            }),
        ),
      }),
  );

  return new Table({ width: { size: 100, type: WidthType.PERCENTAGE }, rows: [headerRow, ...dataRows] });
}

/** Runs → Word runs. A link becomes a real ExternalHyperlink, styled (color + underline) inline so
 * it reads as a link whatever styles the opening app has. */
function runsToChildren(runs: InlineRun[]): ParagraphChild[] {
  return runs
    .filter((run) => run.text.length > 0)
    .map((run) => {
      if (!run.link) return new TextRun({ text: run.text, bold: run.bold, italics: run.italic });
      return new ExternalHyperlink({
        link: run.link,
        children: [
          new TextRun({
            text: run.text,
            bold: run.bold,
            italics: run.italic,
            style: "Hyperlink",
            color: "1A56B0",
            underline: {},
          }),
        ],
      });
    });
}

const MAX_LIST_LEVEL = 8;

/** One Word numbering definition: each level bulleted (• at the top, ◦ nested) or decimal. */
function listLevels(orderedByLevel: boolean[], start: number): ILevelsOptions[] {
  return Array.from({ length: MAX_LIST_LEVEL + 1 }, (_, level) => {
    const ordered = orderedByLevel[level] ?? false;
    return {
      level,
      format: ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
      text: ordered ? `%${level + 1}.` : level === 0 ? "•" : "◦",
      start: level === 0 ? start : 1,
      alignment: AlignmentType.LEFT,
      style: { paragraph: { indent: { left: 360 * (level + 2), hanging: 360 } } },
    };
  });
}

/** Word list numbering for one document. A list's items all share one definition (so a nested
 * numbered level restarts under each parent item, as Word does natively), keyed by the list's
 * shape — which levels are numbered — and its first number. Every list block also gets its own
 * numbering instance, so a numbered list restarts instead of continuing the previous list's count. */
class ListNumbering {
  private instance = 0;
  private readonly definitions = new Map<string, ILevelsOptions[]>();

  /** A fresh numbering instance for one list block, and the reference each of its items uses. */
  forList(block: Extract<BriefBlock, { type: "list" }>): { instance: number; referenceFor: (item: BriefListItem) => string } {
    const orderedByLevel: boolean[] = [];
    for (const item of block.items) {
      const level = Math.min(item.level, MAX_LIST_LEVEL);
      orderedByLevel[level] ??= item.ordered;
    }
    const shape = Array.from({ length: orderedByLevel.length }, (_, i) => orderedByLevel[i] ?? false);
    const start = shape[0] ? block.start : 1;
    const referenceFor = (item: BriefListItem) => {
      // An item whose kind differs from the first item at its level (bullets under one numbered
      // item, numbers under the next) gets a definition with that level flipped, so Word shows
      // the same marker the PDF does.
      const level = Math.min(item.level, MAX_LIST_LEVEL);
      const levels = shape.map((ordered, i) => (i === level ? item.ordered : ordered));
      const reference = `brief-list-${levels.map((o) => (o ? "d" : "b")).join("")}-${start}`;
      if (!this.definitions.has(reference)) this.definitions.set(reference, listLevels(levels, start));
      return reference;
    };
    return { instance: ++this.instance, referenceFor };
  }

  config(): INumberingOptions["config"] {
    return [...this.definitions].map(([reference, levels]) => ({ reference, levels }));
  }
}

function listParagraphs(block: Extract<BriefBlock, { type: "list" }>, numbering: ListNumbering): Paragraph[] {
  const { instance, referenceFor } = numbering.forList(block);
  return block.items.map(
    (item) =>
      new Paragraph({
        numbering: { reference: referenceFor(item), level: Math.min(item.level, MAX_LIST_LEVEL), instance },
        children: runsToChildren(item.runs),
      }),
  );
}

function paragraphsFromBlocks(blocks: BriefBlock[], numbering: ListNumbering): (Paragraph | Table)[] {
  const out: (Paragraph | Table)[] = [];
  for (const block of blocks) {
    switch (block.type) {
      case "heading1":
        out.push(new Paragraph({ heading: HeadingLevel.HEADING_1, text: block.text }));
        break;
      case "heading2":
        out.push(new Paragraph({ heading: HeadingLevel.HEADING_2, text: block.text }));
        break;
      case "heading3":
        out.push(new Paragraph({ heading: HeadingLevel.HEADING_3, text: block.text }));
        break;
      case "heading4":
        out.push(new Paragraph({ heading: HeadingLevel.HEADING_4, text: block.text }));
        break;
      case "paragraph":
        out.push(new Paragraph({ children: runsToChildren(block.runs) }));
        break;
      case "list":
        out.push(...listParagraphs(block, numbering));
        break;
      case "notGenerated":
        out.push(
          new Paragraph({ children: [new TextRun({ text: block.reason ?? "Not generated.", italics: true })] }),
        );
        break;
      case "table":
        out.push(tableFromBlock(block));
        break;
    }
  }
  return out;
}

export async function renderBriefToDocx(doc: BriefDocument): Promise<Buffer> {
  const footerText = `${doc.cover.caseName} — ${formatDate(doc.cover.generatedAt)} — ${DISCLAIMER}`;

  const children: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, text: doc.cover.caseName }),
    new Paragraph({ text: doc.cover.actionType ? `Action Type: ${doc.cover.actionType}` : "Action Type: —" }),
    new Paragraph({ text: doc.cover.jurisdiction ? `Jurisdiction: ${doc.cover.jurisdiction}` : "Jurisdiction: —" }),
    new Paragraph({ text: `Generated: ${formatDate(doc.cover.generatedAt)}` }),
    new Paragraph({ text: `Last Refreshed: ${formatDate(doc.cover.lastRefreshedAt)}` }),
    new Paragraph({ children: [new TextRun({ text: DISCLAIMER, italics: true })] }),
    new Paragraph({ children: [new PageBreak()] }),
    // 1-3: the section titles, their fixed subheadings and the AI text's own top-level headings.
    new TableOfContents("Table of Contents", { hyperlink: true, headingStyleRange: "1-3" }),
  ];

  const numbering = new ListNumbering();
  for (const section of doc.sections) {
    children.push(new Paragraph({ heading: HeadingLevel.HEADING_1, text: section.title }));
    children.push(...paragraphsFromBlocks(section.blocks, numbering));
  }

  const wordDoc = new Document({
    numbering: { config: numbering.config() },
    sections: [
      {
        footers: {
          default: new Footer({ children: [new Paragraph({ children: [new TextRun({ text: footerText })] })] }),
        },
        children,
      },
    ],
  });

  return Packer.toBuffer(wordDoc);
}
