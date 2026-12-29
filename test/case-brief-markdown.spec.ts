/** Case brief markdown cleanup (ilovelawyer-api#825): AI text in the brief becomes real headings,
 * lists, bold/italic runs and citation links instead of raw `#`, `**`, `- ` and `<a …>` text.
 * Synthetic PH / UK / KR snapshots only (test/support/case-brief-samples.ts). */
import { expect } from "chai";
import { describe, it } from "mocha";
import JSZip from "jszip";
import { PDFParse } from "pdf-parse";
import { aiBlocks, briefFilename, buildBriefDocument, type BriefBlock, type BriefDocument } from "../src/utils/case-brief-document";
import { renderBriefToPdf, usesKoreanFont } from "../src/utils/case-brief-pdf-renderer";
import { renderBriefToDocx } from "../src/utils/case-brief-docx-renderer";
import { inlineToPlainText, markdownToBlocks, parseInline } from "../src/utils/markdown-blocks";
import { sampleSnapshot, type SampleJurisdiction } from "./support/case-brief-samples";

type ListBlock = Extract<BriefBlock, { type: "list" }>;
type ParagraphBlock = Extract<BriefBlock, { type: "paragraph" }>;

function section(doc: BriefDocument, title: string): BriefBlock[] {
  const found = doc.sections.find((s) => s.title === title);
  expect(found, title).to.exist;
  return found!.blocks;
}

/** Every piece of visible text in a brief, from blocks and tables alike. */
function allText(doc: BriefDocument): string {
  const parts: string[] = [doc.cover.caseName];
  for (const s of doc.sections) {
    parts.push(s.title);
    for (const b of s.blocks) {
      if (b.type === "paragraph") parts.push(b.runs.map((r) => r.text).join(""));
      else if (b.type === "list") parts.push(...b.items.map((i) => i.runs.map((r) => r.text).join("")));
      else if (b.type === "table") parts.push(...b.headers, ...b.rows.flat());
      else if (b.type !== "notGenerated") parts.push(b.text);
    }
  }
  return parts.join("\n");
}

function expectNoMarkup(text: string, label: string) {
  expect(text, `${label}: **`).to.not.include("**");
  expect(text, `${label}: ###`).to.not.include("###");
  expect(text, `${label}: <a`).to.not.match(/<a[\s>]/i);
  expect(text, `${label}: </`).to.not.match(/<\/[a-z]+>/i);
  expect(text, `${label}: leading "- "`).to.not.match(/^\s*- /m);
  expect(text, `${label}: leading "#"`).to.not.match(/^\s*#/m);
}

async function pdfText(pdf: Buffer): Promise<string> {
  const parser = new PDFParse({ data: pdf });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

async function docxXml(docx: Buffer): Promise<{ document: string; numbering: string; rels: string }> {
  const zip = await JSZip.loadAsync(docx);
  return {
    document: await zip.file("word/document.xml")!.async("string"),
    numbering: await zip.file("word/numbering.xml")!.async("string"),
    rels: await zip.file("word/_rels/document.xml.rels")!.async("string"),
  };
}

function docxVisibleText(xml: string): string {
  return xml
    .split("</w:p>")
    .map((p) => [...p.matchAll(/<w:t[^>]*>([^<]*)<\/w:t>/g)].map((m) => m[1]).join(""))
    .join("\n")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

describe("markdown-blocks inline parsing", () => {
  it("bold, italic and bold+italic become flags, not symbols", () => {
    expect(parseInline("**Bottom line:** the *Sillano* case ***both***")).to.deep.equal([
      { text: "Bottom line:", bold: true },
      { text: " the " },
      { text: "Sillano", italic: true },
      { text: " case " },
      { text: "both", bold: true, italic: true },
    ]);
  });

  it("keeps unmatched or spaced * and _ as literal text, and snake_case intact", () => {
    expect(parseInline("an unmatched *asterisk, 5 * 3, snake_case_name and ____")).to.deep.equal([
      { text: "an unmatched *asterisk, 5 * 3, snake_case_name and ____" },
    ]);
  });

  it("turns an HTML citation anchor into an italic link showing the case name only", () => {
    const runs = parseInline(
      'See <a href="https://juris.ph/case/1" class="legal-ref jurisprudence" target="_blank">Sillano v. JGC Philippines, Inc. (2025) Jurisprudence</a>.',
    );
    expect(runs).to.deep.equal([
      { text: "See " },
      { text: "Sillano v. JGC Philippines, Inc. (2025)", italic: true, link: "https://juris.ph/case/1" },
      { text: "." },
    ]);
  });

  it("reads a UK markdown citation whose label holds brackets and italics", () => {
    const runs = parseInline(
      "[*Nobahar-Cookson v The Hut Group Ltd* [2016] EWCA Civ 128 Jurisprudence](https://caselaw.nationalarchives.gov.uk/ewca/civ/2016/128)",
    );
    expect(runs).to.deep.equal([
      {
        text: "Nobahar-Cookson v The Hut Group Ltd [2016] EWCA Civ 128",
        italic: true,
        link: "https://caselaw.nationalarchives.gov.uk/ewca/civ/2016/128",
      },
    ]);
  });

  it("strips ' Law' from a legislation citation", () => {
    expect(parseInline("[Companies Act 2006, s 172 Law](https://www.legislation.gov.uk/ukpga/2006/46/section/172)")).to.deep.equal([
      { text: "Companies Act 2006, s 172", italic: true, link: "https://www.legislation.gov.uk/ukpga/2006/46/section/172" },
    ]);
  });

  it("a non-citation link keeps its label and is not italicized", () => {
    expect(parseInline("[the form](https://example.com/form)")).to.deep.equal([
      { text: "the form", link: "https://example.com/form" },
    ]);
  });

  it("a relative href (Library route) renders as its label with no link", () => {
    const runs = parseInline(
      'See [Labor Code Art. 294 Law](/homepage/library/law/1) and <a href="/homepage/library/case/2" class="legal-ref jurisprudence">Sillano Jurisprudence</a>.',
    );
    expect(runs.some((r) => r.link)).to.equal(false);
    expect(runs.map((r) => r.text).join("")).to.equal("See Labor Code Art. 294 and Sillano.");
  });

  it("drops code-span backticks, strikethrough markers, escapes and stray HTML tags", () => {
    expect(parseInline("`clause 9.4` ~~old~~ \\*literal\\* <span class=\"x\">kept</span><br>&amp;")).to.deep.equal([
      { text: "clause 9.4 old *literal* kept &" },
    ]);
  });

  it("keeps angle-bracket text that isn't HTML (placeholders, comparisons)", () => {
    expect(parseInline("I, <Full Name>, of legal age, for <5 years")).to.deep.equal([
      { text: "I, <Full Name>, of legal age, for <5 years" },
    ]);
  });

  it("a code span or escape inside a link label keeps its text", () => {
    expect(parseInline("[`clause 9.4` \\*x\\*](https://x.example/a)")).to.deep.equal([
      { text: "clause 9.4 *x*", link: "https://x.example/a" },
    ]);
  });

  it("an ordinary link ending in 'Law' keeps its label; a numbered instrument is a citation", () => {
    expect(parseInline("[Family Law](https://example.org/family-law)")).to.deep.equal([
      { text: "Family Law", link: "https://example.org/family-law" },
    ]);
    expect(parseInline("[Republic Act No. 11232 Law](https://lawphil.net/ra11232)")).to.deep.equal([
      { text: "Republic Act No. 11232", italic: true, link: "https://lawphil.net/ra11232" },
    ]);
  });

  it("table-cell cleanup is inline only: data that looks like block markdown is kept", () => {
    for (const value of ["> 30 days", "- PHP 5,000", "+ 10%", "# of units", "---"]) {
      expect(inlineToPlainText(value), value).to.equal(value);
    }
    expect(
      inlineToPlainText('**bold** <a href="https://x.example" class="legal-ref law">RA 1 Law</a>'),
    ).to.equal("bold RA 1");
  });

  it("emphasis wrapping a link carries over to the link text", () => {
    expect(parseInline("**See [X](https://a.example/x)**")).to.deep.equal([
      { text: "See ", bold: true },
      { text: "X", bold: true, link: "https://a.example/x" },
    ]);
  });
});

describe("markdown-blocks block parsing", () => {
  it("drops fences, rules and blockquote markers but keeps their text", () => {
    const blocks = markdownToBlocks("```markdown\n> quoted **text**\n\n---\n\n* * *\n\nafter\n```");
    expect(blocks.map((b) => b.type)).to.deep.equal(["paragraph", "paragraph"]);
  });

  it("a wrapped line starting with a year stays in its paragraph; only 1. may interrupt one", () => {
    expect(markdownToBlocks("Signed in May\n2024. The employer then left.").map((b) => b.type)).to.deep.equal(["paragraph"]);
    expect(markdownToBlocks("Steps:\n1. File\n2. Serve").map((b) => b.type)).to.deep.equal(["paragraph", "list"]);
  });

  it("keepIndent keeps a drafted line's leading whitespace", () => {
    const [p] = markdownToBlocks("                    JUAN DELA CRUZ\n                    Affiant", { keepIndent: true });
    expect(p).to.deep.equal({
      type: "paragraph",
      runs: [{ text: "                    JUAN DELA CRUZ\n                    Affiant" }],
    });
  });

  it("reads a GFM pipe table into a table block with plain-text cells", () => {
    const [table] = markdownToBlocks("| Head | Estimate |\n|---|:--:|\n| **Backwages** | [PHP](https://x.example) |");
    expect(table).to.deep.equal({ type: "table", headers: ["Head", "Estimate"], rows: [["Backwages", "PHP"]] });
  });

  it("numbered lists restart: a list after a paragraph is a new list with its own start", () => {
    const blocks = markdownToBlocks("1. one\n2. two\n\nbetween\n\n1. again\n\n3. three");
    const lists = blocks.filter((b) => b.type === "list");
    expect(lists).to.have.length(2);
    expect(lists[1]).to.include({ start: 1 });
    expect((lists[1] as { items: unknown[] }).items).to.have.length(2); // loose list: blank lines don't split it
  });

  it("bullets then numbers at the top level are two lists", () => {
    const blocks = markdownToBlocks("- a\n- b\n1. c");
    expect(blocks.map((b) => (b.type === "list" ? b.ordered : b.type))).to.deep.equal([false, true]);
  });
});

describe("buildBriefDocument — markdown cleanup", () => {
  for (const j of ["PH", "UK", "KR"] as SampleJurisdiction[]) {
    it(`${j}: no markdown or HTML markup survives anywhere in the brief`, () => {
      expectNoMarkup(allText(buildBriefDocument(sampleSnapshot(j))), j);
    });
  }

  it("maps AI headings by relative depth: shallowest → Heading 3, deeper → Heading 4", () => {
    const doc = buildBriefDocument(sampleSnapshot("PH"));
    const redTeam = section(doc, "Red Team");
    expect(redTeam[0]).to.deep.equal({ type: "heading3", text: "4. Damages Deflation & Settlement Reality Check" });
    expect(redTeam).to.deep.include({ type: "heading4", text: "D. Employment status is an unresolved exposure" });

    // Facts: ## is this text's shallowest level, so it is Heading 3 and ### is Heading 4.
    const facts = section(doc, "Facts");
    expect(facts[0]).to.deep.equal({ type: "heading3", text: "Background" });
    expect(facts).to.deep.include({ type: "heading4", text: "Key events" });

    // Deeper than two levels clamps to Heading 4.
    expect(aiBlocks("# A\n\n## B\n\n### C\n\n#### D").map((b) => b.type)).to.deep.equal([
      "heading3",
      "heading4",
      "heading4",
      "heading4",
    ]);
  });

  it("numbered headings stay headings; numbered lists restart per list; nested items get a level", () => {
    const redTeam = section(buildBriefDocument(sampleSnapshot("PH")), "Red Team");
    const lists = redTeam.filter((b): b is ListBlock => b.type === "list");
    expect(lists).to.have.length(2);
    expect(lists.map((l) => [l.ordered, l.start])).to.deep.equal([
      [true, 1],
      [true, 1],
    ]);
    expect(lists[0]!.items.map((i) => [i.level, i.ordered])).to.deep.equal([
      [0, true],
      [0, true],
      [1, false],
      [1, false],
    ]);
  });

  it("bullet items keep bold lead-ins as bold runs", () => {
    const facts = section(buildBriefDocument(sampleSnapshot("PH")), "Facts");
    const list = facts.find((b): b is ListBlock => b.type === "list")!;
    expect(list.ordered).to.equal(false);
    expect(list.items[0]!.runs[0]).to.deep.equal({ text: "14 Feb 2026:", bold: true });
  });

  it("PH: an HTML citation anchor becomes an italic link with the case name only", () => {
    const facts = section(buildBriefDocument(sampleSnapshot("PH")), "Facts");
    const citation = facts
      .filter((b): b is ParagraphBlock => b.type === "paragraph")
      .flatMap((b) => b.runs)
      .find((r) => r.link);
    expect(citation).to.deep.equal({
      text: "Sillano v. JGC Philippines, Inc. (2025)",
      italic: true,
      link: "https://juris.ph/case/sillano-v-jgc",
    });
  });

  it("UK: a markdown citation with nested brackets becomes one italic link", () => {
    const court = section(buildBriefDocument(sampleSnapshot("UK")), "For the Court / From the Other Side");
    const link = court
      .filter((b): b is ParagraphBlock => b.type === "paragraph")
      .flatMap((b) => b.runs)
      .find((r) => r.link)!;
    expect(link.text).to.equal("Nobahar-Cookson v The Hut Group Ltd [2016] EWCA Civ 128");
    expect(link.italic).to.equal(true);
  });

  it("UK: an unmatched asterisk stays as literal text", () => {
    const text = allText(buildBriefDocument(sampleSnapshot("UK")));
    expect(text).to.include("An unmatched *asterisk stays as written, and snake_case_names too.");
  });

  it("a relative citation href renders as the plain label, not a link", () => {
    const redTeam = section(buildBriefDocument(sampleSnapshot("PH")), "Red Team");
    const table = redTeam.find((b) => b.type === "table") as Extract<BriefBlock, { type: "table" }>;
    expect(table.rows[1]).to.deep.equal(["Damages", "see Library"]);
  });

  it("table cells are plain text: markdown stripped, anchors reduced to the label", () => {
    const doc = buildBriefDocument(sampleSnapshot("PH"));
    const attribution = section(doc, "Gaps & Attribution").find((b) => b.type === "table") as Extract<
      BriefBlock,
      { type: "table" }
    >;
    expect(attribution.rows[0]![0]).to.equal("Ms. Reyes received one notice — see Sillano.");
    const contradictions = section(doc, "Contradictions")[0] as Extract<BriefBlock, { type: "table" }>;
    expect(contradictions.rows[0]).to.include.members(["dismissal_date", "5 March 2026"]);
    const citations = section(doc, "Citation Checks")[0] as Extract<BriefBlock, { type: "table" }>;
    expect(citations.rows[0]!.slice(0, 2)).to.deep.equal(["the two-notice rule", "Sillano v. JGC Philippines, Inc. (2025)"]);
  });

  it("gaps become one bulleted list, without the model's own '- ' markers", () => {
    const gaps = section(buildBriefDocument(sampleSnapshot("PH")), "Gaps & Attribution");
    const list = gaps.find((b): b is ListBlock => b.type === "list")!;
    expect(list.items.map((i) => i.runs.map((r) => r.text).join(""))).to.deep.equal([
      "No copy of the employment contract.",
      "Payslips for 2025 are missing.",
    ]);
  });

  it("findings: label and notes are parsed; a multi-line note follows as its own list", () => {
    const doc = buildBriefDocument(sampleSnapshot("PH"));
    const issues = section(doc, "Issues, Strengths, Weaknesses, Attack & Defense");
    const issue = issues[1] as ParagraphBlock;
    expect(issue.runs).to.deep.equal([
      { text: "Procedural due process", bold: true },
      { text: " was not observed — Only " },
      { text: "one", italic: true },
      { text: " notice was served." },
    ]);
    // An AI-authored row (notes = the AI marker) gets its grounding tag instead of notes.
    const ukIssue = section(buildBriefDocument(sampleSnapshot("UK")), "Issues, Strengths, Weaknesses, Attack & Defense")[1] as ParagraphBlock;
    expect(ukIssue.runs.map((r) => r.text).join("")).to.equal("Notice may be out of time (AI — grounded in: evidence-01.pdf)");
    const approach = section(doc, "Recommended Approach");
    expect(approach.map((b) => b.type)).to.deep.equal(["paragraph", "list"]);
  });

  it("KR: Korean text survives into the blocks", () => {
    const text = allText(buildBriefDocument(sampleSnapshot("KR")));
    expect(text).to.include("원고 김민수는");
    expect(text).to.include("대법원 2019다12345 판결");
    expect(text).to.not.include("Jurisprudence");
  });
});

describe("case brief rendering smoke test (PDF + DOCX)", function () {
  this.timeout(30_000);

  for (const j of ["PH", "UK", "KR"] as SampleJurisdiction[]) {
    it(`${j}: the PDF text has no leftover markup`, async () => {
      const text = await pdfText(await renderBriefToPdf(buildBriefDocument(sampleSnapshot(j))));
      expectNoMarkup(text, `${j} PDF`);
      expect(text).to.not.include("Jurisprudence");
    });

    it(`${j}: the DOCX text has no leftover markup, and links are real hyperlinks`, async () => {
      const { document, rels } = await docxXml(await renderBriefToDocx(buildBriefDocument(sampleSnapshot(j))));
      expectNoMarkup(docxVisibleText(document), `${j} DOCX`);
      expect(document).to.include("<w:hyperlink ");
      expect(rels).to.match(/TargetMode="External"/);
    });
  }

  it("KR: Korean text extracts from the PDF (Pretendard is embedded)", async () => {
    const brief = buildBriefDocument(sampleSnapshot("KR"));
    expect(usesKoreanFont(brief)).to.equal(true);
    const pdf = await renderBriefToPdf(brief);
    expect(pdf.toString("latin1")).to.include("Pretendard");
    const text = await pdfText(pdf);
    expect(text).to.include("김민수 대 한빛건설 주식회사");
    expect(text).to.include("하자 보수 의무의 이행 여부");
  });

  it("PH Helvetica PDF prints the peso sign as PHP instead of a junk glyph", async () => {
    const brief = buildBriefDocument(sampleSnapshot("PH"));
    brief.sections[0]!.blocks.push({ type: "paragraph", runs: [{ text: "Backwages of ₱420,000." }] });
    const text = await pdfText(await renderBriefToPdf(brief));
    expect(text).to.include("Backwages of PHP 420,000.");
  });

  it("PH and UK keep Helvetica", () => {
    expect(usesKoreanFont(buildBriefDocument(sampleSnapshot("PH")))).to.equal(false);
    expect(usesKoreanFont(buildBriefDocument(sampleSnapshot("UK")))).to.equal(false);
  });

  it("PDF citation links are clickable annotations to the source URL", async () => {
    const pdf = await renderBriefToPdf(buildBriefDocument(sampleSnapshot("PH")));
    expect(pdf.toString("latin1")).to.include("https://juris.ph/case/sillano-v-jgc");
  });

  it("DOCX: AI headings use Heading 3/4 and the TOC covers levels 1-3", async () => {
    const { document } = await docxXml(await renderBriefToDocx(buildBriefDocument(sampleSnapshot("PH"))));
    expect(document).to.include('w:val="Heading3"');
    expect(document).to.include('w:val="Heading4"');
    expect(document).to.match(/TOC \\h \\o (&quot;|")1-3(&quot;|")/);
  });

  it("DOCX: every list gets its own numbering instance, so numbered lists restart", async () => {
    const { document, numbering } = await docxXml(await renderBriefToDocx(buildBriefDocument(sampleSnapshot("PH"))));
    const redTeam = document.slice(document.indexOf("4. Damages Deflation"));
    const numIds = [...redTeam.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
    expect(new Set(numIds).size).to.equal(2); // the two Red Team numbered lists
    for (const id of new Set(numIds)) {
      expect(numbering).to.match(new RegExp(`<w:num w:numId="${id}"[^>]*>[\\s\\S]*?<w:startOverride w:val="1"/>`));
    }
    expect(numbering).to.include('w:val="decimal"');
    expect(numbering).to.include('w:val="bullet"');
  });

  it("DOCX: a nested item of another kind than its level's first item keeps its own marker", async () => {
    const brief = buildBriefDocument(sampleSnapshot("UK"));
    brief.sections[0]!.blocks = aiBlocks("1. a\n   - x\n2. b\n   1. y");
    const { document, numbering } = await docxXml(await renderBriefToDocx(brief));
    const abstractOf = (text: string) => {
      const paragraph = document.split("</w:p>").find((p) => p.includes(`>${text}</w:t>`))!;
      const numId = /<w:numId w:val="(\d+)"\/>/.exec(paragraph)![1];
      return new RegExp(`<w:num w:numId="${numId}"[^>]*><w:abstractNumId w:val="(\\d+)"/`).exec(numbering)![1];
    };
    // x (bullet) and y (number) sit at the same level but use different definitions.
    expect(abstractOf("x")).to.not.equal(abstractOf("y"));
  });
});

describe("Korean case brief", () => {
  const snapshot = {
    case: { caseName: "[테스트] 김서연 v. 박정호 임대차보증금 반환", actionType: null, jurisdiction: "서울중앙지방법원" },
    reconstruction: {
      narrative: "임대차계약은 2024년 3월 1일 체결되었다.",
      narrativeCourt: null,
      narrativeOpposing: null,
      gaps: [],
      claims: [{ text: "임대차계약은 체결되었다.", category: "GROUNDED", sourceLabel: "계약서" }],
    },
    findings: [],
    procedure: { items: [] },
    redTeamAssessment: null,
    evidence: { contradictions: [] },
    law: { citations: [] },
    documents: [],
    lastRefreshedAt: null,
  } as unknown as Parameters<typeof buildBriefDocument>[0];

  it("writes its own headings, tables and empty sections in Korean", () => {
    const brief = buildBriefDocument(snapshot, "ko");
    const text = JSON.stringify(brief);
    expect(brief.sections.map((s) => s.title)).to.include.members(["사실관계", "법원 제출용 / 상대방 관점", "공백 및 근거", "레드팀"]);
    expect(text).to.include("생성되지 않았습니다.");
    expect(text).to.include("사건 데이터에 근거함");
    for (const english of ["For the Court", "Not generated", "GROUNDED", "Statement"]) expect(text).not.to.include(english);
  });

  it("stays English by default", () => {
    const brief = buildBriefDocument(snapshot);
    expect(brief.sections[0]!.title).to.equal("Facts");
  });

  it("keeps the Korean case name in the file name", () => {
    expect(briefFilename("[테스트] 김서연 v. 박정호 임대차보증금 반환", "ko", "pdf")).to.equal("테스트-김서연-v-박정호-임대차보증금-반환-사건개요서.pdf");
    expect(briefFilename("Doe v. Roe", "en", "docx")).to.equal("Doe-v-Roe-case-brief.docx");
  });

  it("renders a Korean PDF and DOCX", async () => {
    const brief = buildBriefDocument(snapshot, "ko");
    expect((await renderBriefToPdf(brief)).subarray(0, 4).toString()).to.equal("%PDF");
    expect((await renderBriefToDocx(brief)).length).to.be.greaterThan(0);
  });
});
