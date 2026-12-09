import { Document, Paragraph, TextRun, HeadingLevel, Packer, Footer, AlignmentType } from "docx";
import PDFDocument from "pdfkit";
import { listItemLabels, markdownToBlocks, type InlineRun } from "./markdown-blocks";

// Renders chat-wonder's drafted legal text (affidavits, pleadings, contracts) as a plain document.
// Deliberately separate from the case-brief renderers: those wrap a BriefDocument in a cover page
// (Action Type / Jurisdiction / Last Refreshed) and a table of contents, which make no sense for a
// document the user will sign or file — this one outputs just the drafted text.

const DISCLAIMER = "AI-assisted draft — counsel must review.";
const PAGE_MARGIN = 72;

type Block =
  | { type: "heading"; text: string }
  // `lines` keeps the drafter's own line breaks — signature, notary and caption blocks are
  // single-newline-separated lines that must not be merged into one paragraph.
  | { type: "paragraph"; lines: InlineRun[][] };

/** Splits runs at their "\n" line breaks into lines of runs. */
function splitLines(runs: InlineRun[]): InlineRun[][] {
  const lines: InlineRun[][] = [[]];
  for (const run of runs) {
    run.text.split("\n").forEach((text, i) => {
      if (i > 0) lines.push([]);
      if (text) lines[lines.length - 1]!.push({ ...run, text });
    });
  }
  return lines.map((line) => (line.length ? line : [{ text: "" }]));
}

/** A draft is printed as written, so lists and tables stay as lines of text — only the markdown
 * markers go (shared parsing: markdown-blocks.ts). */
function toBlocks(content: string): Block[] {
  return markdownToBlocks(content).map((block): Block => {
    switch (block.type) {
      case "heading":
        return { type: "heading", text: block.text };
      case "paragraph":
        return { type: "paragraph", lines: splitLines(block.runs) };
      case "list": {
        const labels = listItemLabels(block);
        return {
          type: "paragraph",
          lines: block.items.flatMap((item, i) => {
            const [first = [], ...rest] = splitLines(item.runs);
            const marker = { text: `${"    ".repeat(item.level)}${labels[i] || "• "}` };
            return [[marker, ...first], ...rest];
          }),
        };
      }
      case "table":
        return { type: "paragraph", lines: [block.headers, ...block.rows].map((row) => [{ text: row.join(" | ") }]) };
    }
  });
}

export async function renderGeneratedDocx(content: string): Promise<Buffer> {
  const children = toBlocks(content).map((block) => {
    if (block.type === "heading") {
      return new Paragraph({
        heading: HeadingLevel.HEADING_2,
        alignment: AlignmentType.CENTER,
        spacing: { before: 200, after: 200 },
        children: [new TextRun({ text: block.text, bold: true })],
      });
    }
    const runs = block.lines.flatMap((segments, i) =>
      segments.map(
        (s, j) => new TextRun({ text: s.text, bold: s.bold, italics: s.italic, break: i > 0 && j === 0 ? 1 : undefined }),
      ),
    );
    return new Paragraph({ spacing: { after: 160 }, children: runs });
  });

  const wordDoc = new Document({
    styles: { default: { document: { run: { font: "Times New Roman", size: 24 } } } },
    sections: [
      {
        footers: {
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [new TextRun({ text: DISCLAIMER, italics: true, size: 16, color: "666666" })],
              }),
            ],
          }),
        },
        children,
      },
    ],
  });

  return Packer.toBuffer(wordDoc);
}

// pdfkit's built-in fonts are WinAnsi only — the peso sign isn't in that set and renders as junk.
const toWinAnsi = (text: string) => text.replace(/₱/g, "PHP ");

export function renderGeneratedPdf(content: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: PAGE_MARGIN, bufferPages: true });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    // Same approach (and reason) as case-brief-pdf-renderer's footer: pdfkit's .text() paginates if
    // the line sits below the bottom margin, and pageAdded would re-enter this handler forever, so
    // the bottom margin is zeroed only while the footer is drawn.
    const drawFooter = () => {
      const { x: cursorX, y: cursorY } = doc;
      const bottomMargin = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc
        .font("Helvetica-Oblique")
        .fontSize(8)
        .fillColor("#666666")
        .text(DISCLAIMER, PAGE_MARGIN, doc.page.height - 45, {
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

    for (const block of toBlocks(content)) {
      if (block.type === "heading") {
        doc.font("Times-Bold").fontSize(13).text(toWinAnsi(block.text), { align: "center" });
        doc.moveDown(0.6);
        continue;
      }
      for (const segments of block.lines) {
        segments.forEach((s, i) => {
          doc
            .font(s.bold ? (s.italic ? "Times-BoldItalic" : "Times-Bold") : s.italic ? "Times-Italic" : "Times-Roman")
            .fontSize(12)
            .text(toWinAnsi(s.text), { continued: i < segments.length - 1 });
        });
      }
      doc.moveDown(0.6);
    }

    doc.end();
  });
}
