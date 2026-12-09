import { expect } from "chai";
import { describe, it } from "mocha";
import JSZip from "jszip";
import { PDFParse } from "pdf-parse";
import { renderBriefToPdf } from "../src/utils/case-brief-pdf-renderer";
import { renderBriefToDocx } from "../src/utils/case-brief-docx-renderer";
import { parseMarkdownBlocks } from "../src/utils/markdown-brief-parse";
import type { BriefDocument } from "../src/utils/case-brief-document";

// The sample from issue #210: a heading at two depths, a bold lead-in, an italic case name, a
// bullet list with bold lead-ins, and the raw HTML citation anchor the AI's legal mode emits.
const RED_TEAM_SAMPLE =
  "#### D. Employment status is an unresolved exposure\n\n" +
  "**Bottom line:** the claim survives only if *Sillano* is distinguished. " +
  '<a href="https://juris.ph/case/sillano-v-jgc" class="legal-ref jurisprudence" target="_blank">' +
  "Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a> sets the standard.\n\n" +
  "### 4. Damages Deflation & Settlement Reality Check\n\n" +
  "**Risk of Total Loss: 60 percent.**\n\n" +
  "- **For Elena:** push for early settlement\n" +
  "- **For the firm:** flag the exposure to the partner";

function briefWithRedTeam(content: string): BriefDocument {
  return {
    cover: {
      caseName: "Test Case",
      actionType: null,
      jurisdiction: null,
      generatedAt: new Date("2026-01-01"),
      lastRefreshedAt: null,
    },
    sections: [{ title: "Red Team", blocks: parseMarkdownBlocks(content) }],
  };
}

async function pdfText(pdf: Buffer): Promise<string> {
  const parser = new PDFParse({ data: pdf });
  try {
    const result = await parser.getText();
    return result.pages.map((p: { text: string }) => p.text).join("\n");
  } finally {
    await parser.destroy();
  }
}

async function docxText(docxBuffer: Buffer): Promise<string> {
  const zip = await JSZip.loadAsync(docxBuffer);
  const xml = await zip.file("word/document.xml")!.async("string");
  return xml.replace(/<[^>]+>/g, " ");
}

describe("Case Brief formatting smoke test (issue #210)", () => {
  it("PDF has no markdown syntax or raw HTML anchors, and keeps the clean citation text", async () => {
    const pdf = await renderBriefToPdf(briefWithRedTeam(RED_TEAM_SAMPLE));
    const text = await pdfText(pdf);

    expect(text).to.not.match(/#{1,6}\s/);
    expect(text).to.not.include("**");
    expect(text).to.not.include("<a ");
    expect(text).to.include("Employment status is an unresolved exposure");
    expect(text).to.include("Damages Deflation");
    expect(text).to.include("Bottom line:");
    expect(text).to.include("Sillano v. JGC Philippines, Inc. (2025)");
    expect(text).to.not.include("Sillano v. JGC Philippines, Inc. (2025) Jurisprudence");
    expect(text).to.include("For Elena:");
  });

  it("DOCX has no markdown syntax or raw HTML anchors in its XML text, and keeps the clean citation text", async () => {
    const docxBuffer = await renderBriefToDocx(briefWithRedTeam(RED_TEAM_SAMPLE));
    const text = await docxText(docxBuffer);

    expect(text).to.not.include("**");
    expect(text).to.not.include("<a ");
    expect(text).to.include("Employment status is an unresolved exposure");
    expect(text).to.include("Bottom line:");
    expect(text).to.include("Sillano v. JGC Philippines, Inc. (2025)");
    expect(text).to.not.include("Sillano v. JGC Philippines, Inc. (2025) Jurisprudence");
    expect(text).to.include("For Elena:");
  });

  it("DOCX links the citation as a real hyperlink relationship, not plain text", async () => {
    const docxBuffer = await renderBriefToDocx(briefWithRedTeam(RED_TEAM_SAMPLE));
    const zip = await JSZip.loadAsync(docxBuffer);
    const relsXml = await zip.file("word/_rels/document.xml.rels")!.async("string");
    expect(relsXml).to.include("https://juris.ph/case/sillano-v-jgc");
  });
});
