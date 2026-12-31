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
  TableLayoutType,
  sectionMarginDefaults,
  sectionPageSizeDefaults,
  type ILevelsOptions,
  type INumberingOptions,
  type IBaseParagraphStyleOptions,
  type IParagraphStyleOptions,
  type IStylesOptions,
  type ParagraphChild,
} from "docx";
import { BRIEF_LABELS, briefLabels, usesKoreanFont, type BriefBlock, type BriefDocument, type BriefListItem, type InlineRun } from "./case-brief-document";


function formatDate(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "—";
}

// This renderer doesn't set a custom page size/margin, so the document uses docx's own (A4,
// 1" margins) — the usable width a table must fit inside without Word/docx-preview expanding it.
const USABLE_WIDTH_TWIPS = sectionPageSizeDefaults.WIDTH - sectionMarginDefaults.LEFT - sectionMarginDefaults.RIGHT;

/** Statement / Category / Source tables get a wider Statement column — equal thirds cramp the
 * long text column while leaving Category (a single word) mostly empty. Mirrors columnWidths()
 * in case-brief-pdf-renderer.ts, same policy for both output formats. Any other table keeps
 * equal widths. Widths are fixed twips (DXA) of the page's usable width, not percentages — Word
 * and docx-preview can otherwise auto-expand a 100%-wide table past the page/panel, which is what
 * cropped the Attribution table's right-hand columns (issue #842). */
function columnWidthsTwips(headers: string[]): number[] {
  const isAttribution = Object.values(BRIEF_LABELS).some((l) => l.attributionHeaders.join("|") === headers.join("|"));
  const weights = isAttribution ? [0.5, 0.15, 0.35] : headers.map(() => 1 / headers.length);
  return weights.map((w) => Math.round(w * USABLE_WIDTH_TWIPS));
}

function tableFromBlock(block: Extract<BriefBlock, { type: "table" }>): Table {
  const widths = columnWidthsTwips(block.headers);

  const headerRow = new TableRow({
    children: block.headers.map(
      (h, i) =>
        new TableCell({
          width: { size: widths[i]!, type: WidthType.DXA },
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
              width: { size: widths[i]!, type: WidthType.DXA },
              children: [new Paragraph({ text: cell })],
            }),
        ),
      }),
  );

  // Fixed layout + DXA (twip) column widths, not a 100%-wide PERCENTAGE table: Word and
  // docx-preview are both free to expand a percentage-based table past the page/panel to fit a
  // long cell's content, which is what cropped the Attribution table's right-hand columns with no
  // way to scroll to them (issue #842).
  return new Table({
    width: { size: USABLE_WIDTH_TWIPS, type: WidthType.DXA },
    layout: TableLayoutType.FIXED,
    rows: [headerRow, ...dataRows],
  });
}

/** Whether italic text is set in italics. A Korean brief (the same rule that puts the PDF in
 * Pretendard) uses the upright face wherever italic would be: Hangul has no italic, and Word and
 * LibreOffice would otherwise draw a synthesized slant. Citations stay recognizable as links. */
interface RenderOptions {
  italics: boolean;
}

/** Runs → Word runs. A link becomes a real ExternalHyperlink, styled (color + underline) inline so
 * it reads as a link whatever styles the opening app has. */
function runsToChildren(runs: InlineRun[], options: RenderOptions): ParagraphChild[] {
  return runs
    .filter((run) => run.text.length > 0)
    .map((run) => {
      const italics = options.italics ? run.italic : undefined;
      if (!run.link) return new TextRun({ text: run.text, bold: run.bold, italics });
      return new ExternalHyperlink({
        link: run.link,
        children: [
          new TextRun({
            text: run.text,
            bold: run.bold,
            italics,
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

function listParagraphs(
  block: Extract<BriefBlock, { type: "list" }>,
  numbering: ListNumbering,
  options: RenderOptions,
): Paragraph[] {
  const { instance, referenceFor } = numbering.forList(block);
  return block.items.map(
    (item) =>
      new Paragraph({
        numbering: { reference: referenceFor(item), level: Math.min(item.level, MAX_LIST_LEVEL), instance },
        children: runsToChildren(item.runs, options),
      }),
  );
}

function paragraphsFromBlocks(
  blocks: BriefBlock[],
  numbering: ListNumbering,
  options: RenderOptions,
): (Paragraph | Table)[] {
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
        out.push(new Paragraph({ children: runsToChildren(block.runs, options) }));
        break;
      case "list":
        out.push(...listParagraphs(block, numbering, options));
        break;
      case "notGenerated":
        out.push(
          new Paragraph({ children: [new TextRun({ text: block.reason ?? "Not generated.", italics: options.italics || undefined })] }),
        );
        break;
      case "table":
        out.push(tableFromBlock(block));
        break;
    }
  }
  return out;
}

/** The library's own heading look (sizes and colors), written out in full so every opening app
 * gets the same styles instead of its built-in ones: each heading carries its outline level, which
 * the table of contents field (\o "1-3") collects headings by, and a Korean brief sets italics
 * off on every heading (Heading 4 defaults to italic in Word, the library and LibreOffice). */
function headingStyles(options: RenderOptions): IStylesOptions["default"] {
  const heading = (level: number, run: IBaseParagraphStyleOptions["run"]): IBaseParagraphStyleOptions => ({
    run: { ...run, italics: options.italics ? run?.italics : false },
    paragraph: { outlineLevel: level - 1, keepNext: true },
  });
  return {
    title: { run: { size: 56, italics: options.italics ? undefined : false } },
    heading1: heading(1, { color: "2E74B5", size: 32 }),
    heading2: heading(2, { color: "2E74B5", size: 26 }),
    heading3: heading(3, { color: "1F4D78", size: 24 }),
    heading4: heading(4, { color: "2E74B5", italics: true }),
    heading5: heading(5, { color: "2E74B5" }),
    heading6: heading(6, { color: "1F4D78" }),
  };
}

/** Table of contents entry size, the same as body text (Word's default 10 pt). */
const TOC_ENTRY_SIZE = 20;

/** The "toc 1"-"toc 3" styles the TOC field's entries are drawn in. Left undefined, each app uses
 * its own: LibreOffice's set a larger East Asian size, so Hangul entries came out 12 pt next to
 * 10 pt Latin entries and leaders. Defined here with one size for every script (w:sz covers Latin
 * and East Asian text, w:szCs complex scripts), upright and regular, so an entry never takes on
 * its heading's look. */
function tocStyles(): IParagraphStyleOptions[] {
  return [1, 2, 3].map((level) => ({
    id: `TOC${level}`,
    name: `toc ${level}`,
    basedOn: "Normal",
    next: "Normal",
    run: { size: TOC_ENTRY_SIZE, sizeComplexScript: TOC_ENTRY_SIZE, bold: false, italics: false },
    paragraph: { indent: { left: 220 * (level - 1) }, spacing: { after: 100 } },
  }));
}

export async function renderBriefToDocx(doc: BriefDocument): Promise<Buffer> {
  const options: RenderOptions = { italics: !usesKoreanFont(doc) };
  const labels = briefLabels(doc.language);
  const footerText = `${doc.cover.caseName} — ${formatDate(doc.cover.generatedAt)} — ${labels.disclaimer}`;

  const children: (Paragraph | Table)[] = [
    new Paragraph({ heading: HeadingLevel.TITLE, text: doc.cover.caseName }),
    new Paragraph({ text: `${labels.actionType}: ${doc.cover.actionType ?? "—"}` }),
    new Paragraph({ text: `${labels.jurisdiction}: ${doc.cover.jurisdiction ?? "—"}` }),
    new Paragraph({ text: `${labels.generated}: ${formatDate(doc.cover.generatedAt)}` }),
    new Paragraph({ text: `${labels.lastRefreshed}: ${formatDate(doc.cover.lastRefreshedAt)}` }),
    new Paragraph({ children: [new TextRun({ text: labels.disclaimer, italics: options.italics || undefined })] }),
    new Paragraph({ children: [new PageBreak()] }),
    // 1-3: the section titles, their fixed subheadings and the AI text's own top-level headings.
    new TableOfContents(labels.tableOfContents, { hyperlink: true, headingStyleRange: "1-3" }),
  ];

  const numbering = new ListNumbering();
  for (const section of doc.sections) {
    children.push(new Paragraph({ heading: HeadingLevel.HEADING_1, text: section.title }));
    children.push(...paragraphsFromBlocks(section.blocks, numbering, options));
  }

  const wordDoc = new Document({
    styles: { default: headingStyles(options), paragraphStyles: tocStyles() },
    // The table of contents is a field Word fills in; this makes Word offer to update fields on open.
    features: { updateFields: true },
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
