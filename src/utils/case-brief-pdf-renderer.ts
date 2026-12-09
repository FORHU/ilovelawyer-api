import PDFDocument from "pdfkit";
import type { BriefBlock, BriefDocument, InlineRun } from "./case-brief-document";
import { listItemLabels } from "./markdown-blocks";
import { SUMMARY_FONT_BOLD, SUMMARY_FONT_REGULAR } from "./client-case-summary-pdf-renderer";

const DISCLAIMER = "AI-assisted draft — counsel must review.";
const PAGE_MARGIN = 50;
const TEXT_COLOR = "#000000";
const LINK_COLOR = "#1a56b0";
const LIST_INDENT = 14;
const LIST_MARKER_WIDTH = 16;

/** The four faces the brief draws with, and how text is prepared for them. */
export interface BriefFonts {
  regular: string;
  bold: string;
  italic: string;
  boldItalic: string;
  encode: (text: string) => string;
}

// pdfkit's built-in fonts are WinAnsi only — the peso sign isn't in that set and prints as junk.
export const toWinAnsi = (text: string) => text.replace(/₱\s?/g, "PHP ");

const HELVETICA: BriefFonts = {
  regular: "Helvetica",
  bold: "Helvetica-Bold",
  italic: "Helvetica-Oblique",
  boldItalic: "Helvetica-BoldOblique",
  encode: toWinAnsi,
};

// Pretendard (SIL OFL 1.1, the same files the client case summary PDF uses) has Hangul glyphs,
// which the built-in PDF fonts lack. It has no italic face, so italic text (citations included)
// falls back to the upright face; citations stay recognizable by their link color and underline.
const PRETENDARD: BriefFonts = {
  regular: "Brief-Regular",
  bold: "Brief-Bold",
  italic: "Brief-Regular",
  boldItalic: "Brief-Bold",
  encode: (text) => text,
};

const HANGUL_RE = /[\u1100-\u11ff\u3130-\u318f\ua960-\ua97f\uac00-\ud7af\ud7b0-\ud7ff]/;

/** A KR brief, or any brief holding Korean text, is drawn in Pretendard; every other brief keeps
 * Helvetica. Decided once for the whole document so the faces never mix mid-page. */
export function usesKoreanFont(document: BriefDocument): boolean {
  const jurisdiction = document.cover.jurisdiction ?? "";
  return /^\s*kr\s*$|korea/i.test(jurisdiction) || HANGUL_RE.test(JSON.stringify(document));
}

function fontFor(fonts: BriefFonts, run: InlineRun): string {
  if (run.bold) return run.italic ? fonts.boldItalic : fonts.bold;
  return run.italic ? fonts.italic : fonts.regular;
}

/** Draws runs as one wrapped paragraph. pdfkit carries a `continued: true` chain's width/indent
 * over from its first call only, and every other option over from the previous call unless set
 * again — so position and width go on the first call, `link`/`underline` are set on every call
 * (null/false when the run isn't a link), and the last run ends the chain with continued: false. */
function drawRuns(
  doc: PDFKit.PDFDocument,
  fonts: BriefFonts,
  runs: InlineRun[],
  size: number,
  at?: { x: number; y: number; width: number },
) {
  const parts = runs.filter((r) => r.text.length > 0);
  if (parts.length === 0) parts.push({ text: "" });
  parts.forEach((run, i) => {
    doc
      .font(fontFor(fonts, run))
      .fontSize(size)
      .fillColor(run.link ? LINK_COLOR : TEXT_COLOR);
    const options: PDFKit.Mixins.TextOptions = {
      continued: i < parts.length - 1,
      link: run.link ?? null,
      underline: !!run.link,
    };
    const text = fonts.encode(run.text);
    if (i === 0 && at) doc.text(text, at.x, at.y, { ...options, width: at.width });
    else doc.text(text, options);
  });
  doc.fillColor(TEXT_COLOR);
}

/** Bulleted / numbered list with a hanging indent: the marker sits in its own column and wrapped
 * lines align with the item's text, not the marker. • for top-level bullets, ◦ for nested ones. */
function drawList(doc: PDFKit.PDFDocument, fonts: BriefFonts, block: Extract<BriefBlock, { type: "list" }>) {
  const labels = listItemLabels(block);
  const right = doc.page.width - PAGE_MARGIN;
  // The number column fits the widest number in the list ("10." needs more room than "1.").
  doc.font(fonts.regular).fontSize(10);
  const numberWidth = Math.max(0, ...labels.map((l) => doc.widthOfString(l.trim()))) + 6;
  block.items.forEach((item, i) => {
    doc.font(fonts.regular).fontSize(10);
    // Keep the marker and the first line together: a marker alone at the foot of a page would
    // leave its text to start on the next one.
    if (doc.y + doc.currentLineHeight(true) > doc.page.height - doc.page.margins.bottom) doc.addPage();
    const markerX = PAGE_MARGIN + LIST_INDENT * item.level;
    const textX = markerX + (item.ordered ? Math.max(LIST_MARKER_WIDTH, numberWidth) : LIST_MARKER_WIDTH);
    const y = doc.y;
    if (item.ordered) {
      doc.fillColor(TEXT_COLOR).text(labels[i]!.trim(), markerX, y, { width: textX - markerX, lineBreak: false });
    } else {
      // Drawn rather than typed: "◦" isn't in Helvetica's WinAnsi set and would print as junk.
      const centerY = y + doc.currentLineHeight() / 2 - 0.5;
      const bullet = doc.circle(markerX + 3, centerY, item.level === 0 ? 1.8 : 1.6);
      if (item.level === 0) bullet.fill(TEXT_COLOR);
      else bullet.lineWidth(0.7).stroke(TEXT_COLOR);
    }
    drawRuns(doc, fonts, item.runs, 10, { x: textX, y, width: right - textX });
    doc.moveDown(0.2);
  });
  doc.x = PAGE_MARGIN;
  doc.moveDown(0.3);
}

function formatDate(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "—";
}

const CELL_PADDING = 8;
const ROW_GAP = 4;
const MIN_ROW_HEIGHT = 14;

/** Statement / Category / Source tables get a wider Statement column — equal thirds cramp the
 * long text column while leaving Category (a single word) mostly empty. Any other table keeps
 * equal widths. */
export function columnWidths(headers: string[], usableWidth: number): number[] {
  const isAttribution = headers.join("|") === "Statement|Category|Source";
  const weights = isAttribution ? [0.5, 0.15, 0.35] : headers.map(() => 1 / headers.length);
  return weights.map((w) => w * usableWidth);
}

/** A row is as tall as its tallest cell — measuring only the first cell let a wrapped Source
 * filename spill into the next row. */
export function measureRowHeight(doc: PDFKit.PDFDocument, cells: string[], widths: number[]): number {
  const tallest = Math.max(
    ...cells.map((cell, i) => doc.heightOfString(cell || "", { width: widths[i]! - CELL_PADDING })),
  );
  return Math.max(tallest, MIN_ROW_HEIGHT);
}

/** pdfkit has no table primitive — this hand-rolls a fixed-column-width row renderer. A row that
 * would cross the bottom margin moves to a new page (pdfkit would otherwise split it mid-cell),
 * and the header row repeats at the top of each continuation page. */
function drawTable(doc: PDFKit.PDFDocument, fonts: BriefFonts, rawHeaders: string[], rawRows: string[][]) {
  // Column widths key off the header names as written; cell text is encoded for the font.
  const usableWidth = doc.page.width - PAGE_MARGIN * 2;
  const widths = columnWidths(rawHeaders, usableWidth);
  const headers = rawHeaders.map(fonts.encode);
  const rows = rawRows.map((row) => row.map(fonts.encode));
  const xs = widths.map((_, i) => PAGE_MARGIN + widths.slice(0, i).reduce((a, b) => a + b, 0));
  const bottomLimit = () => doc.page.height - PAGE_MARGIN;

  const drawRow = (cells: string[], bold: boolean) => {
    doc.font(bold ? fonts.bold : fonts.regular).fontSize(9);
    const rowHeight = measureRowHeight(doc, cells, widths);
    const startY = doc.y;
    cells.forEach((cell, i) => {
      doc.text(cell, xs[i]!, startY, { width: widths[i]! - CELL_PADDING });
    });
    doc.y = startY + rowHeight + ROW_GAP;
    doc
      .moveTo(PAGE_MARGIN, doc.y - 2)
      .lineTo(PAGE_MARGIN + usableWidth, doc.y - 2)
      .strokeColor("#cccccc")
      .stroke();
  };

  drawRow(headers, true);
  for (const row of rows) {
    doc.font(fonts.regular).fontSize(9);
    const needed = measureRowHeight(doc, row, widths) + ROW_GAP;
    const fresh = doc.y <= doc.page.margins.top + 1;
    // A row taller than a whole page can't fit anywhere — start it on a fresh page and let it run.
    if (!fresh && doc.y + needed > bottomLimit()) {
      doc.addPage();
      drawRow(headers, true);
    }
    drawRow(row, false);
  }
  doc.x = PAGE_MARGIN;
  doc.moveDown(0.5);
}

function drawBlock(doc: PDFKit.PDFDocument, fonts: BriefFonts, block: BriefBlock) {
  switch (block.type) {
    case "heading1":
      doc.font(fonts.bold).fontSize(16).text(fonts.encode(block.text));
      doc.moveDown(0.3);
      break;
    case "heading2":
      doc.font(fonts.bold).fontSize(13).text(fonts.encode(block.text));
      doc.moveDown(0.2);
      break;
    case "heading3":
      doc.moveDown(0.2);
      doc.font(fonts.bold).fontSize(12).text(fonts.encode(block.text));
      doc.moveDown(0.2);
      break;
    case "heading4":
      doc.font(fonts.bold).fontSize(11).text(fonts.encode(block.text));
      doc.moveDown(0.15);
      break;
    case "paragraph":
      drawRuns(doc, fonts, block.runs, 10);
      doc.moveDown(0.4);
      break;
    case "list":
      drawList(doc, fonts, block);
      break;
    case "notGenerated":
      doc
        .font(fonts.italic)
        .fontSize(10)
        .fillColor("#666666")
        .text(block.reason ?? "Not generated.");
      doc.fillColor("#000000");
      doc.moveDown(0.4);
      break;
    case "table":
      drawTable(doc, fonts, block.headers, block.rows);
      break;
  }
}

export function renderBriefToPdf(document: BriefDocument): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    let fonts = HELVETICA;
    if (usesKoreanFont(document)) {
      doc.registerFont(PRETENDARD.regular, SUMMARY_FONT_REGULAR);
      doc.registerFont(PRETENDARD.bold, SUMMARY_FONT_BOLD);
      fonts = PRETENDARD;
    }

    const footerText = `${document.cover.caseName} — ${formatDate(document.cover.generatedAt)} — ${DISCLAIMER}`;
    const drawFooter = () => {
      // Reproduced locally as a RangeError: Maximum call stack size exceeded before this fix.
      // pdfkit's .text() always runs through LineWrapper, which decides whether to paginate by
      // checking `y + lineHeight > page.height - page.margins.bottom` — regardless of whether the
      // call was given an explicit x/y. The footer sits at/past that bottom-margin line by
      // design, so LineWrapper called continueOnNewPage() itself, which fires `pageAdded` again,
      // which calls drawFooter() again, which fails the same check again — infinite recursion
      // until the stack blows. (lineBreak: false does NOT prevent this — it only skips wrapping a
      // single line's *width*, not this vertical fit check.)
      // Fix: zero out the bottom margin only for the duration of this draw, so pdfkit's own fit
      // check sees the full page height as available and never decides to paginate for a footer
      // that's deliberately drawn past the normal content margin.
      const { x: cursorX, y: cursorY } = doc;
      const bottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      const bottom = doc.page.height - PAGE_MARGIN + 15;
      doc
        .font(fonts.regular)
        .fontSize(8)
        .fillColor("#666666")
        .text(fonts.encode(footerText), PAGE_MARGIN, bottom, {
          width: doc.page.width - PAGE_MARGIN * 2,
          align: "center",
        });
      doc.fillColor("#000000");
      doc.page.margins.bottom = bottomMargin;
      doc.x = cursorX;
      doc.y = cursorY;
    };
    doc.on("pageAdded", drawFooter);
    drawFooter(); // pageAdded doesn't fire for the first page created by the constructor

    doc.font(fonts.bold).fontSize(22).text(fonts.encode(document.cover.caseName));
    doc
      .font(fonts.regular)
      .fontSize(11)
      .text(fonts.encode(`Action Type: ${document.cover.actionType ?? "—"}`))
      .text(fonts.encode(`Jurisdiction: ${document.cover.jurisdiction ?? "—"}`))
      .text(`Generated: ${formatDate(document.cover.generatedAt)}`)
      .text(`Last Refreshed: ${formatDate(document.cover.lastRefreshedAt)}`);
    doc.font(fonts.italic).fontSize(10).text(DISCLAIMER);
    doc.moveDown(1);

    for (const section of document.sections) {
      doc.addPage();
      doc.font(fonts.bold).fontSize(18).text(fonts.encode(section.title));
      doc.moveDown(0.5);
      for (const block of section.blocks) drawBlock(doc, fonts, block);
    }

    doc.end();
  });
}
