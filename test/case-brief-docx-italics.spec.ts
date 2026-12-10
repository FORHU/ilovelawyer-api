import { expect } from "chai";
import { describe, it } from "mocha";
import JSZip from "jszip";
import { renderBriefToDocx } from "../src/utils/case-brief-docx-renderer";
import type { BriefDocument } from "../src/utils/case-brief-document";

/** A brief with an italic citation link, a plain italic run, a 4th-level subheading and a
 * not-generated section — every place the DOCX would set italics. */
function brief(jurisdiction: string, citation = "G.R. No. 12345"): BriefDocument {
  return {
    cover: { caseName: "Test Case", actionType: null, jurisdiction, generatedAt: new Date("2026-01-01"), lastRefreshedAt: null },
    sections: [
      {
        title: "Legal Analysis",
        blocks: [
          { type: "heading3", text: "Issues" },
          { type: "heading4", text: "Defect claim" },
          {
            type: "paragraph",
            runs: [
              { text: "See " },
              { text: citation, italic: true, link: "https://example.com/case" },
              { text: " and " },
              { text: "emphasis", italic: true },
            ],
          },
        ],
      },
      { title: "Strategy", blocks: [{ type: "notGenerated" }] },
    ],
  };
}

async function parts(doc: BriefDocument): Promise<{ document: string; styles: string; settings: string }> {
  const zip = await JSZip.loadAsync(await renderBriefToDocx(doc));
  const read = (name: string) => zip.file(name)!.async("string");
  return { document: await read("word/document.xml"), styles: await read("word/styles.xml"), settings: await read("word/settings.xml") };
}

function style(styles: string, id: string): string {
  const match = styles.match(new RegExp(`<w:style w:type="paragraph" w:styleId="${id}">[^]*?</w:style>`));
  expect(match, `style ${id}`).to.not.equal(null);
  return match![0];
}

/** The `<w:r>` run whose text is `text`. */
function runFor(document: string, text: string): string {
  const match = [...document.matchAll(/<w:r>[^]*?<\/w:r>/g)].map((m) => m[0]).find((r) => r.includes(`>${text}</w:t>`));
  expect(match, `run for ${text}`).to.not.equal(undefined);
  return match!;
}

const ITALIC_ON = /<w:i\/>|<w:i w:val="(true|1|on)"\/>/;

describe("Case Brief DOCX italics and heading styles", () => {
  it("a KR brief sets no italics on citation links, italic runs or headings", async () => {
    const { document, styles } = await parts(brief("KR"));
    expect(document).to.not.match(ITALIC_ON);
    expect(runFor(document, "G.R. No. 12345")).to.include('w:rStyle w:val="Hyperlink"');
    for (const id of ["Title", "Heading1", "Heading2", "Heading3", "Heading4", "Heading5", "Heading6"]) {
      const s = style(styles, id);
      expect(s, id).to.not.match(ITALIC_ON);
      expect(s, id).to.include('<w:i w:val="false"/>');
    }
  });

  it("a brief with Hangul text follows the KR rule whatever its jurisdiction", async () => {
    const { document, styles } = await parts(brief("Seoul", "대법원 2019다12345"));
    expect(document).to.not.match(ITALIC_ON);
    expect(style(styles, "Heading4")).to.not.match(ITALIC_ON);
  });

  for (const jurisdiction of ["PH", "UK"]) {
    it(`a ${jurisdiction} brief keeps italics on citation links, italic runs and Heading 4`, async () => {
      const { document, styles } = await parts(brief(jurisdiction));
      expect(runFor(document, "G.R. No. 12345")).to.match(ITALIC_ON);
      expect(runFor(document, "emphasis")).to.match(ITALIC_ON);
      expect(runFor(document, "Not generated.")).to.match(ITALIC_ON);
      expect(style(styles, "Heading4")).to.match(ITALIC_ON);
    });
  }

  for (const jurisdiction of ["KR", "PH", "UK"]) {
    it(`${jurisdiction}: Heading 1-6 styles carry outline levels for the table of contents`, async () => {
      const { document, styles, settings } = await parts(brief(jurisdiction));
      for (let level = 1; level <= 6; level++) {
        expect(style(styles, `Heading${level}`)).to.include(`<w:outlineLvl w:val="${level - 1}"/>`);
      }
      expect(style(styles, "Title")).to.not.include("w:outlineLvl");
      expect(document).to.match(/TOC [^<]*\\o (&quot;|")1-3(&quot;|")/);
      expect(settings).to.include("<w:updateFields/>");
    });
  }

  it("TOC 1-3 entry styles set one size for every script, so Hangul entries match the rest", async () => {
    const { styles } = await parts(brief("KR"));
    for (let level = 1; level <= 3; level++) {
      const toc = style(styles, `TOC${level}`);
      expect(toc, `TOC${level}`).to.include(`<w:name w:val="toc ${level}"/>`);
      expect(toc, `TOC${level}`).to.include('<w:sz w:val="20"/>');
      expect(toc, `TOC${level}`).to.include('<w:szCs w:val="20"/>');
      expect(toc, `TOC${level}`).to.not.match(ITALIC_ON);
      expect(toc, `TOC${level}`).to.not.match(/<w:b\/>/);
      expect(toc, `TOC${level}`).to.not.match(/w:basedOn w:val="Heading/);
    }
  });
});
