import { expect } from "chai";
import { describe, it } from "mocha";
import { parseInlineRuns, parseMarkdownBlocks } from "../src/utils/markdown-brief-parse";

describe("parseInlineRuns", () => {
  it("splits plain text, bold and italic into separate runs", () => {
    const runs = parseInlineRuns("**Bottom line:** the case is weak for *Sillano*.");
    expect(runs).to.deep.equal([
      { text: "Bottom line:", bold: true },
      { text: " the case is weak for " },
      { text: "Sillano", italic: true },
      { text: "." },
    ]);
  });

  it("supports underscore italics", () => {
    const runs = parseInlineRuns("call it _res judicata_ here");
    expect(runs).to.deep.equal([
      { text: "call it " },
      { text: "res judicata", italic: true },
      { text: " here" },
    ]);
  });

  it("turns a markdown link into a link run", () => {
    const runs = parseInlineRuns("see [Sillano v. JGC Philippines, Inc. (2025)](https://juris.ph/case/sillano)");
    expect(runs).to.deep.equal([
      { text: "see " },
      { text: "Sillano v. JGC Philippines, Inc. (2025)", link: "https://juris.ph/case/sillano" },
    ]);
  });

  it("converts a raw HTML citation anchor into a link run and drops the trailing suffix", () => {
    const html =
      '<a href="https://juris.ph/case/sillano-v-jgc" class="legal-ref jurisprudence" target="_blank">' +
      "Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a>";
    const runs = parseInlineRuns(html);
    expect(runs).to.deep.equal([
      { text: "Sillano v. JGC Philippines, Inc. (2025)", link: "https://juris.ph/case/sillano-v-jgc" },
    ]);
  });

  it("strips stray HTML tags that are not anchors", () => {
    expect(parseInlineRuns("a <strong>bold</strong> word")).to.deep.equal([{ text: "a bold word" }]);
  });

  it("returns one empty run for an empty string rather than an empty array", () => {
    expect(parseInlineRuns("")).to.deep.equal([{ text: "" }]);
  });
});

describe("parseMarkdownBlocks", () => {
  it("maps every heading level to heading3 and keeps paragraphs as runs", () => {
    const blocks = parseMarkdownBlocks(
      "#### D. Employment status is an unresolved exposure\n\n" +
        "### 4. Damages Deflation & Settlement Reality Check\n\n" +
        "**Bottom line:** the exposure is real.",
    );
    expect(blocks).to.deep.equal([
      { type: "heading3", text: "D. Employment status is an unresolved exposure" },
      { type: "heading3", text: "4. Damages Deflation & Settlement Reality Check" },
      { type: "paragraph", runs: [{ text: "Bottom line:", bold: true }, { text: " the exposure is real." }] },
    ]);
  });

  it("groups consecutive bullet lines into one list block", () => {
    const blocks = parseMarkdownBlocks(
      "- **For Elena:** push for settlement\n- **For the firm:** flag the exposure\n\nAfter the list.",
    );
    expect(blocks).to.deep.equal([
      {
        type: "list",
        ordered: false,
        items: [
          [{ text: "For Elena:", bold: true }, { text: " push for settlement" }],
          [{ text: "For the firm:", bold: true }, { text: " flag the exposure" }],
        ],
      },
      { type: "paragraph", runs: [{ text: "After the list." }] },
    ]);
  });

  it("groups consecutive numbered lines into one ordered list block", () => {
    const blocks = parseMarkdownBlocks("1. First step\n2. Second step");
    expect(blocks).to.deep.equal([
      {
        type: "list",
        ordered: true,
        items: [[{ text: "First step" }], [{ text: "Second step" }]],
      },
    ]);
  });

  it("starts a new list block when the marker style switches from bulleted to numbered", () => {
    const blocks = parseMarkdownBlocks("- bullet one\n1. number one");
    expect(blocks).to.deep.equal([
      { type: "list", ordered: false, items: [[{ text: "bullet one" }]] },
      { type: "list", ordered: true, items: [[{ text: "number one" }]] },
    ]);
  });

  it("joins wrapped lines within one blank-line-delimited paragraph with a space", () => {
    const blocks = parseMarkdownBlocks("first line\nsecond line\n\nnext paragraph");
    expect(blocks).to.deep.equal([
      { type: "paragraph", runs: [{ text: "first line second line" }] },
      { type: "paragraph", runs: [{ text: "next paragraph" }] },
    ]);
  });

  it("produces no markdown or HTML-anchor syntax in any run or heading text", () => {
    const sample =
      "#### D. Employment status\n\n" +
      "**Risk of Total Loss: 60 percent.** See " +
      '<a href="https://juris.ph/case/sillano" class="legal-ref jurisprudence" target="_blank">' +
      "Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a>.\n\n" +
      "- **For Elena:** settle now";
    const blocks = parseMarkdownBlocks(sample);
    const serialized = JSON.stringify(blocks);
    expect(serialized).to.not.match(/[#*]/);
    expect(serialized).to.not.match(/<a /);
  });
});
