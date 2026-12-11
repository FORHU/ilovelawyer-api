/** Case brief PDF pagination fixes (ilovelawyer-api#842): the footer used to be drawn from a
 * `pageAdded` handler, which could change the active font/size/color mid-paragraph when a run
 * chain crossed a page break ("overlapping" text); and every section unconditionally started a
 * fresh page, which could leave a blank page behind one that had already auto-paginated. */
import { expect } from "chai";
import { describe, it } from "mocha";
import PDFDocument from "pdfkit";
import { PDFParse } from "pdf-parse";
import { renderBriefToPdf, needsNewSectionPage } from "../src/utils/case-brief-pdf-renderer";
import type { BriefDocument } from "../src/utils/case-brief-document";

function emptyBrief(): BriefDocument {
  return {
    cover: {
      caseName: "Test Case",
      actionType: null,
      jurisdiction: null,
      generatedAt: new Date("2026-01-01"),
      lastRefreshedAt: null,
    },
    sections: [],
  };
}

async function pdfPages(pdf: Buffer): Promise<string[]> {
  const parser = new PDFParse({ data: pdf });
  try {
    const result = await parser.getText();
    return result.pages.map((p: { text: string }) => p.text);
  } finally {
    await parser.destroy();
  }
}

describe("needsNewSectionPage", () => {
  it("is false on a fresh page (nothing drawn since the top margin)", () => {
    const doc = new PDFDocument({ margin: 50 });
    expect(needsNewSectionPage(doc)).to.equal(false);
    doc.end();
  });

  it("is true once something has been drawn below the top margin", () => {
    const doc = new PDFDocument({ margin: 50 });
    doc.text("some content");
    expect(needsNewSectionPage(doc)).to.equal(true);
    doc.end();
  });
});

describe("Case Brief PDF pagination (issue #842)", () => {
  it("every page carries exactly one footer, including the last page of a long brief", async () => {
    const brief = emptyBrief();
    // Enough filler paragraphs to force several pages across two sections.
    const filler = Array.from({ length: 10 }, (_, i) => ({
      type: "paragraph" as const,
      runs: [{ text: `Filler paragraph number ${i}. `.repeat(40) }],
    }));
    brief.sections.push({ title: "Section One", blocks: filler });
    brief.sections.push({ title: "Section Two", blocks: filler });

    const pdf = await renderBriefToPdf(brief);
    const pages = await pdfPages(pdf);
    expect(pages.length).to.be.greaterThan(3);
    for (const [i, page] of pages.entries()) {
      // Page 1 also carries the cover's own disclaimer line, so it legitimately has two
      // "AI-assisted draft" occurrences; every other page should have exactly the footer's one.
      const footerCount = (page.match(/AI-assisted draft/g) ?? []).length;
      expect(footerCount, `page ${i + 1}`).to.equal(i === 0 ? 2 : 1);
    }
  });

  it("no page is left blank (footer-only) when a section follows content that already auto-paginated", async () => {
    const brief = emptyBrief();
    // A long run of short paragraphs is likely to leave a page break landing exactly at the top
    // margin at some point across many pages — any such boundary must not produce a page with
    // nothing but the shared footer on it.
    const manyShortParagraphs = Array.from({ length: 150 }, (_, i) => ({
      type: "paragraph" as const,
      runs: [{ text: `Line ${i} of the first section, just long enough to wrap sometimes.` }],
    }));
    brief.sections.push({ title: "Section One", blocks: manyShortParagraphs });
    brief.sections.push({ title: "Section Two", blocks: [{ type: "paragraph", runs: [{ text: "Short." }] }] });

    const pdf = await renderBriefToPdf(brief);
    const pages = await pdfPages(pdf);
    for (const [i, page] of pages.entries()) {
      const withoutFooter = page
        .split("\n")
        .filter((line) => !line.includes("AI-assisted draft"))
        .join("\n")
        .trim();
      expect(withoutFooter, `page ${i + 1} should not be blank`).to.not.equal("");
    }
  });

  it("a paragraph whose run chain crosses a page break keeps every run's text intact and in order", async () => {
    const brief = emptyBrief();
    // One paragraph built from many runs (alternating plain/bold/link) long enough that pdfkit's
    // own line-wrapping must paginate mid-chain, inside drawRuns()'s `continued: true` loop.
    const runs = Array.from({ length: 300 }, (_, i) =>
      i % 3 === 0
        ? { text: `BOLDMARK${i} `, bold: true }
        : i % 3 === 1
          ? { text: `linkmark${i} `, link: "https://example.com/case" }
          : { text: `plain${i} ` },
    );
    brief.sections.push({ title: "Long Paragraph", blocks: [{ type: "paragraph", runs }] });

    const pdf = await renderBriefToPdf(brief);
    const pages = await pdfPages(pdf);
    const all = pages.join("\n");
    expect(pages.length).to.be.greaterThan(1);
    // Every marker survives, and in its original order — a corrupted mid-chain page break could
    // drop, duplicate, or reorder text instead of just mis-sizing it.
    const order = [...all.matchAll(/(BOLDMARK\d+|linkmark\d+|plain\d+)/g)].map((m) => m[1]);
    const expected = runs.map((r) => r.text.trim());
    expect(order).to.deep.equal(expected);
  });
});
