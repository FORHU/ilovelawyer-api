import { expect } from "chai";
import { describe, it } from "mocha";
import JSZip from "jszip";
import { renderBriefToDocx } from "../src/utils/case-brief-docx-renderer";
import type { BriefDocument } from "../src/utils/case-brief-document";

function briefWithTable(headers: string[], rows: string[][]): BriefDocument {
  return {
    cover: {
      caseName: "Test Case",
      actionType: null,
      jurisdiction: null,
      generatedAt: new Date("2026-01-01"),
      lastRefreshedAt: null,
    },
    sections: [{ title: "Gaps & Attribution", blocks: [{ type: "table", headers, rows }] }],
  };
}

/** docx is a zip of OOXML; column widths land as `w:tcW w:w="<twips>"` on each header cell's
 * `w:tcPr`, fixed DXA (not a percentage — issue #842 moved tables to fixed twip widths so Word and
 * docx-preview can't expand a 100%-wide table past the page). Pull those out in document order to
 * check the ratios — no docx-parsing library in this repo already, so this reads the XML directly. */
async function headerCellWidths(docxBuffer: Buffer): Promise<number[]> {
  const zip = await JSZip.loadAsync(docxBuffer);
  const xml = await zip.file("word/document.xml")!.async("string");
  const matches = [...xml.matchAll(/<w:tcW w:type="dxa" w:w="(\d+)"/g)];
  return matches.map((m) => Number(m[1]));
}

describe("Case Brief DOCX table layout", () => {
  it("attribution table: Statement column is wider than Category and Source", async () => {
    const docxBuffer = await renderBriefToDocx(
      briefWithTable(["Statement", "Category", "Source"], [["a statement", "GROUNDED", "a-source.pdf"]]),
    );
    const widths = await headerCellWidths(docxBuffer);
    // First row of table cells: Statement, Category, Source (in that column order).
    const [statement, category, source] = widths;
    expect(statement).to.be.greaterThan(category!);
    expect(statement).to.be.greaterThan(source!);
  });

  it("a non-attribution table keeps equal column widths", async () => {
    const docxBuffer = await renderBriefToDocx(
      briefWithTable(["Date", "Event", "Note", "Ref"], [["d", "e", "n", "r"]]),
    );
    const widths = await headerCellWidths(docxBuffer);
    const [first, ...rest] = widths;
    for (const w of rest) expect(w).to.equal(first);
  });

  it("the table is fixed layout at a fixed twip width, not a 100%-wide auto-fit table (issue #842)", async () => {
    const docxBuffer = await renderBriefToDocx(
      briefWithTable(["Statement", "Category", "Source"], [["a statement", "GROUNDED", "a-source.pdf"]]),
    );
    const zip = await JSZip.loadAsync(docxBuffer);
    const xml = await zip.file("word/document.xml")!.async("string");
    // Word and docx-preview can both expand a PERCENTAGE/AUTOFIT table past the page or preview
    // panel to fit a long cell's content, with no way to scroll back to the cropped columns —
    // fixed layout and DXA widths pin the table to the page's own usable width instead.
    expect(xml).to.match(/<w:tblLayout w:type="fixed"\/>/);
    expect(xml).to.not.match(/<w:tblW w:type="pct"/);
    const tableWidth = /<w:tblW w:type="dxa" w:w="(\d+)"/.exec(xml);
    expect(tableWidth, "table width should be a fixed DXA value").to.not.equal(null);
    expect(Number(tableWidth![1])).to.be.greaterThan(0);
  });

  it("table cells stay plain text next to run paragraphs and lists", async () => {
    const brief = briefWithTable(["Statement", "Category", "Source"], [["a statement", "GROUNDED", "a-source.pdf"]]);
    brief.sections[0]!.blocks.push(
      { type: "paragraph", runs: [{ text: "lead ", bold: true }, { text: "rest" }] },
      { type: "list", ordered: false, start: 1, items: [{ level: 0, ordered: false, runs: [{ text: "a bullet" }] }] },
    );
    const zip = await JSZip.loadAsync(await renderBriefToDocx(brief));
    const xml = await zip.file("word/document.xml")!.async("string");
    expect(xml).to.include("a statement");
    expect(xml).to.match(/<w:b\/>[^]*?lead /);
    expect(xml).to.match(/<w:numPr>[^]*?a bullet/);
  });
});
