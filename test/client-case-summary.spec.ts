/** The client's Case summary (ilovelawyer-client#137): what goes in it, what never does, and that the
 * PDF draws Korean as well as English. Pure — no database, no S3. */
import { expect } from "chai";
import { describe, it } from "mocha";
import fs from "fs";
import { PDFParse } from "pdf-parse";
import { buildCaseSummaryDocument, caseSummaryFilename, type CaseSummaryInput } from "../src/utils/client-case-summary-document";
import { safeDocumentEntryName, caseBundleFilename } from "../src/utils/client-case-bundle";
import { renderCaseSummaryToPdf, SUMMARY_FONT_BOLD, SUMMARY_FONT_REGULAR, SUMMARY_LOGO } from "../src/utils/client-case-summary-pdf-renderer";
import type { CaseIntake, IntakeSource } from "../src/types/client-intake";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import { sealIntakeField } from "../src/utils/intake-field-crypto";
import { CASE_QUESTIONS_PLAN } from "../src/repositories/case-questions.repository";
import { applyFactEdits } from "../src/utils/client-question-turn";

const CHAT: IntakeSource = { kind: "CLIENT", messageId: "m1", documentId: null, documentName: null, page: null };
const DOC: IntakeSource = { kind: "DOCUMENT", messageId: null, documentId: "d1", documentName: "tenancy.pdf", page: 2 };
const DETAILS: IntakeSource = { kind: "CASE_DETAILS", messageId: null, documentId: null, documentName: null, page: null };

function intake(overrides: Partial<CaseIntake> = {}): CaseIntake {
  return {
    generatedAt: "2026-11-18T09:30:00.000Z",
    status: "READY",
    updates: { allowed: true, leftToday: 3 },
    summary: "AI SUMMARY PARAGRAPH",
    people: [{ id: "p1", name: "Acme Lettings", role: "the landlord's agent", text: "the landlord's agent", sources: [DETAILS] }],
    timeline: [
      { id: "t1", date: "2026-03-12", datePrecision: "DAY", text: "Moved out and returned the keys", sources: [CHAT] },
      { id: "t2", date: "2026-04-01", datePrecision: "MONTH", text: "Asked for the deposit back", sources: [CHAT] },
      { id: "t3", date: null, datePrecision: "UNKNOWN", text: "Agent stopped replying", sources: [CHAT] },
    ],
    facts: [{ id: "f1", text: "The deposit was £1,200", sources: [DOC] }],
    goals: [{ id: "g1", text: "Get the full deposit back", sources: [CHAT] }],
    concerns: [{ id: "c1", text: "Worried about legal costs", sources: [CHAT] }],
    questionsForLawyer: [{ id: "q1", text: "Was the deposit protected?", sources: [CHAT] }],
    deadlines: [{ id: "d1", date: "2026-12-01", text: "The agent said to reply by 1 December", sources: [CHAT, DOC] }],
    missing: [{ id: "x1", question: "When was the deposit paid?", why: "A lawyer will ask when it was protected." }],
    conflicts: [{ id: "k1", description: "The rent is £950 in the chat but £995 in the tenancy", sources: [CHAT, DOC] }],
    storySoFar: [],
    completeness: { ready: false, criteria: [{ key: "dates", label: "Key dates", met: true }] },
    formFields: {
      parties: [],
      witnesses: [],
      typeOfAction: [],
      venue: null,
      timeline: [],
      clientGoals: [],
      relationship: [],
      roleAndTerms: [],
      reasonGiven: [],
      missing: [],
    },
    ...overrides,
  };
}

function input(overrides: Partial<CaseSummaryInput> = {}): CaseSummaryInput {
  return {
    title: "Deposit not returned",
    areas: ["Housing"],
    ukJurisdiction: "England and Wales",
    outsideUk: false,
    where: "Leeds",
    notes: "My landlord kept my deposit.",
    documentNames: ["tenancy.pdf", "photos.zip"],
    intake: intake(),
    tenantCode: "UK",
    lang: "en",
    ...overrides,
  };
}

async function textOf(pdf: Buffer): Promise<string> {
  const parser = new PDFParse({ data: pdf });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}

describe("Client case summary — contents", () => {
  it("preserves a later client-sourced term through an older correction, even while its review is pending", () => {
    const file = intake();
    file.formFields.roleAndTerms = [{ id: "later", text: "The fee is separate from the £620 deposit.", sources: [{ ...CHAT, messageId: "m3" }] }];
    const turn = { messageId: "m2", id: "conversation", question: "", why: "", answer: "£520 was withheld", skipped: false,
      edits: [{ detail: "terms" as const, value: "£520 withheld", replace: { before: "£620", after: "£520" } }] };
    applyFactEdits(file, [turn], new Map([["m2", 0], ["m3", 1]]));
    expect(file.formFields.roleAndTerms.map(i => i.text)).to.deep.equal(["£520 withheld", "The fee is separate from the £620 deposit."]);
  });

  it("drops superseded prose until an extraction reads the accepted correction", async () => {
    const plan = sealIntakeField(JSON.stringify({ questions: [], turns: [{ messageId: "new", edits: [{ detail: "terms", value: "£520 withheld" }] }] }), CASE_QUESTIONS_PLAN, true);
    for (const marker of [undefined, "older", "new"]) {
      const db = { intakeMessage: { findMany: async () => [{ id: "new" }] }, caseClientIntake: { findUnique: async () => ({ data: { ...intake(), sourceValidationVersion: 1,
        facts: [], timeline: [], people: [], goals: [], deadlines: [], conflicts: [], summary: marker === "new" ? "£520 withheld" : "£620 withheld", lastCorrectionMessageId: marker },
        case: { documents: [], clientQuestions: { plan }, intakeMessages: [] } }) } };
      const stored = (await ClientIntakeRepo.find("case", db as any))!.data as unknown as CaseIntake;
      const doc = buildCaseSummaryDocument(input({ intake: stored }));
      expect(doc.aiSummary?.text ?? null).to.equal(marker === "new" ? "£520 withheld" : null);
      expect(JSON.stringify(doc)).to.include("£520 withheld").and.not.include("£620 withheld");
      expect(stored).not.to.have.property("lastCorrectionMessageId");
    }
  });

  for (const [opening, middle, latest] of [["£410", "£360", "£385"], ["41만 원", "36만 원", "385,000원"], ["₱410", "₱360", "₱385"]]) {
    it(`keeps correction history truthful and excludes resolved discrepancies for ${opening}`, () => {
      const edit = (id: string, before: string, after: string) => ({ id, messageId: id, question: "", why: "", answer: after,
        skipped: false, value: null, edits: [{ detail: "terms" as const, value: after, replace: { before, after } }] });
      const chat2 = { ...CHAT, messageId: "m2" }, chat3 = { ...CHAT, messageId: "m3" };
      const original = `Corrected from ${opening} to ${middle}`;
      const file = intake({
        timeline: [{ id: "history", date: null, datePrecision: "UNKNOWN", text: original, sources: [chat2] }],
        facts: [{ id: "current", text: `${latest}, not ${middle}`, sources: [chat3] }],
        conflicts: [
          { id: "resolved", description: `${opening} / ${middle} / ${latest}`, sources: [CHAT, chat2, chat3] },
          { id: "independent", description: `${opening} / ${latest}`, sources: [DOC, chat3] },
          { id: "other", description: "Two different dates for the handover", sources: [CHAT, chat3] },
        ],
      });
      const turns = [edit("m2", opening, middle), edit("m3", middle, latest)];
      applyFactEdits(file, turns, new Map([["m1", 1], ["m2", 2], ["m3", 3]]), `${opening} deposit withheld`);
      expect(file.timeline[0]?.text).to.equal(original);
      expect(file.facts[0]?.text).to.equal(`${latest}, not ${middle}`);
      expect(file.conflicts.map(c => c.id)).to.deep.equal(["independent", "other"]);
      expect(buildCaseSummaryDocument(input({ title: `${opening} deposit withheld`, intake: file })).title).to.equal("Housing");
      expect(applyFactEdits(intake(), turns, undefined, "My case title").useCaseAreaForBriefTitle).to.be.undefined;
    });
  }

  for (const lang of ["en", "ko"] as const) {
    it(`exports the current terms and reason with their sources in ${lang}`, async function () {
      this.timeout(15_000);
      const file = intake();
      file.formFields.roleAndTerms = [{ id: "edit1", text: "520 corrected", sources: [CHAT] }];
      file.formFields.reasonGiven = [{ id: "evidence1", text: "Cleaning invoice", sources: [DOC] }];
      const pdf = await renderCaseSummaryToPdf(buildCaseSummaryDocument(input({ intake: file, lang, tenantCode: lang === "ko" ? "KR" : "UK" })));
      const content = await textOf(pdf);
      expect(content).to.include("520 corrected").and.include("Cleaning invoice").and.include("tenancy.pdf");
    });
  }

  it("has the case details, the client's words and every intake section, in order", () => {
    const doc = buildCaseSummaryDocument(input());
    expect(doc.kicker).to.equal("Case summary");
    expect(doc.details).to.deep.equal([
      { label: "Type of issue", value: "Housing" },
      { label: "Part of the UK", value: "England and Wales" },
      { label: "Where", value: "Leeds" },
    ]);
    expect(doc.description).to.deep.equal({ label: "In your words", text: "My landlord kept my deposit." });
    expect(doc.sections.map((s) => [s.kind, s.title])).to.deep.equal([
      ["callout", "Deadlines, as you stated them"],
      ["list", "People and organisations involved"],
      ["dated", "Timeline"],
      ["list", "Facts"],
      ["list", "What you want"],
      ["list", "Your concerns"],
      ["list", "Questions for a lawyer"],
      ["list", "Information still missing"],
      ["list", "Accounts that don't match"],
      ["list", "Documents you uploaded"],
    ]);
    expect(doc.pageLabel).to.equal("Page {n} of {total}");
    expect(doc.asOf).to.equal("As of 18 November 2026");
    expect(doc.disclaimer).to.equal("Prepared from the information you gave us. It isn't legal advice.");
  });

  it("includes the intake's summary, labelled AI-written as the Overview labels it", () => {
    expect(buildCaseSummaryDocument(input()).aiSummary).to.deep.equal({
      label: "Summary",
      tag: "AI-written · check it against what you said",
      text: "AI SUMMARY PARAGRAPH",
    });
    expect(buildCaseSummaryDocument(input({ lang: "ko" })).aiSummary!.tag).to.equal("AI 작성 · 말씀하신 내용과 맞는지 확인하세요");
    expect(buildCaseSummaryDocument(input({ intake: intake({ summary: null }) })).aiSummary).to.equal(null);
    expect(buildCaseSummaryDocument(input({ intake: intake({ summary: "   " }) })).aiSummary).to.equal(null);
  });

  it("prints each case-file fact in the same wording as the case panel, with its source line", () => {
    // Retest 2026-12-16: the panel showed "The buyer paid ..." while the PDF printed "I paid ...".
    const terms = [{ id: "t", text: "I paid Ang Holdings ₱18,000 for a printer.", display: "The client paid Ang Holdings ₱18,000 for a printer.", sources: [CHAT] },
      { id: "u", text: "Delivery is due next month.", sources: [CHAT] }];
    const doc = buildCaseSummaryDocument(input({ intake: intake({ formFields: { ...intake().formFields, roleAndTerms: terms } }) }));
    expect(doc.sections.find((s) => s.title === "Role and terms")!.items.map((i) => i.text))
      .to.deep.equal(["The client paid Ang Holdings ₱18,000 for a printer.", "Delivery is due next month."]);
  });

  it("leaves out the readiness criteria", () => {
    expect(JSON.stringify(buildCaseSummaryDocument(input()))).to.not.include("Key dates");
  });

  it("prints each deadline as stated, with its date only when given, and its sources", () => {
    const deadlines = buildCaseSummaryDocument(input()).sections.find((s) => s.title === "Deadlines, as you stated them")!;
    expect(deadlines.items).to.deep.equal([
      { text: "The agent said to reply by 1 December", date: "1 December 2026", source: "Source: what you said in the chat; tenancy.pdf, page 2" },
    ]);
    const undated = buildCaseSummaryDocument(input({ intake: intake({ deadlines: [{ id: "d", date: null, text: "Within 14 days", sources: [CHAT] }] }) }));
    expect(undated.sections.find((s) => s.title.startsWith("Deadlines"))!.items[0]!.date).to.equal("Date not given");
  });

  it("dates timeline events at the precision they were given", () => {
    const timeline = buildCaseSummaryDocument(input()).sections.find((s) => s.title === "Timeline")!;
    expect(timeline.items.map((i) => i.date)).to.deep.equal(["12 March 2026", "April 2026", "Date not given"]);
  });

  it("puts why a missing piece matters under it", () => {
    const missing = buildCaseSummaryDocument(input()).sections.find((s) => s.title === "Information still missing")!;
    expect(missing.items).to.deep.equal([{ text: "When was the deposit paid?", note: "A lawyer will ask when it was protected." }]);
  });

  it("lists uploaded documents by name only", () => {
    const docs = buildCaseSummaryDocument(input()).sections.find((s) => s.title === "Documents you uploaded")!;
    expect(docs.items).to.deep.equal([{ text: "tenancy.pdf" }, { text: "photos.zip" }]);
  });

  it("drops empty sections and an empty description", () => {
    const doc = buildCaseSummaryDocument(
      input({ notes: "  ", documentNames: [], intake: intake({ concerns: [], conflicts: [], missing: [], people: [] }) }),
    );
    expect(doc.description).to.equal(null);
    expect(doc.sections.map((s) => s.title)).to.not.include.members(["Your concerns", "Accounts that don't match", "Documents you uploaded"]);
  });

  it("asks which part of the UK only on the UK site, and says when it's outside or unknown", () => {
    expect(buildCaseSummaryDocument(input({ ukJurisdiction: null, outsideUk: true })).details[1]).to.deep.equal({ label: "Part of the UK", value: "Outside the UK" });
    expect(buildCaseSummaryDocument(input({ ukJurisdiction: null })).details[1]).to.deep.equal({ label: "Part of the UK", value: "Not known yet" });
    const kr = buildCaseSummaryDocument(input({ tenantCode: "KR", ukJurisdiction: null, where: "서울" }));
    expect(kr.details.map((d) => d.label)).to.deep.equal(["Type of issue", "Where"]);
  });

  it("speaks Korean when asked, on the site's own calendar", () => {
    const doc = buildCaseSummaryDocument(input({ lang: "ko", tenantCode: "KR", intake: intake({ generatedAt: "2026-11-18T20:00:00.000Z" }) }));
    expect(doc.kicker).to.equal("사건 요약");
    // 20:00 UTC on the 18th is already the 19th in Seoul.
    expect(doc.asOf).to.equal("2026년 11월 19일 기준");
    expect(doc.disclaimer).to.equal("제공해 주신 정보로 작성했습니다. 법률 자문이 아닙니다.");
    expect(doc.sections.find((s) => s.title === "직접 말씀하신 기한")!.items[0]!.source).to.equal("출처: 채팅에서 말씀하신 내용; tenancy.pdf, 2쪽");
  });
});

describe("Client case summary — filename", () => {
  const now = new Date("2026-11-20T10:00:00.000Z");

  it("slugs the title and dates it on the site's calendar", () => {
    expect(caseSummaryFilename("Landlord won't return my deposit!", now, "UK")).to.equal("case-summary-landlord-won-t-return-my-deposit-2026-11-20.pdf");
    expect(caseSummaryFilename("x", new Date("2026-11-20T23:30:00.000Z"), "KR")).to.equal("case-summary-x-2026-11-21.pdf");
  });

  it("keeps Korean letters and strips path characters", () => {
    expect(caseSummaryFilename("전세 보증금 반환", now, "KR")).to.equal("case-summary-전세-보증금-반환-2026-11-20.pdf");
    expect(caseSummaryFilename("../a/b:c*?\"<>|", now, "UK")).to.equal("case-summary-a-b-c-2026-11-20.pdf");
    expect(caseSummaryFilename(" *** ", now, "UK")).to.equal("case-summary-case-2026-11-20.pdf");
  });
});

describe("Client case bundle — filenames", () => {
  const now = new Date("2026-11-20T10:00:00.000Z");

  it("prefixes a document's entry name with 8 chars of its id, so same-named files never collide", () => {
    expect(safeDocumentEntryName("abcdef12-3456-7890", "tenancy.pdf")).to.equal("documents/abcdef12-tenancy.pdf");
  });

  it("strips path separators and control characters from the document name", () => {
    expect(safeDocumentEntryName("abcdef12-0000", "../../etc/passwd")).to.equal("documents/abcdef12-.._.._etc_passwd");
    expect(safeDocumentEntryName("abcdef12-0000", null)).to.equal("documents/abcdef12-document");
  });

  it("names the zip like the pdf but with a .zip extension", () => {
    expect(caseBundleFilename("Landlord won't return my deposit!", now, "UK")).to.equal("case-export-landlord-won-t-return-my-deposit-2026-11-20.zip");
  });
});

describe("Client case summary — PDF", function () {
  this.timeout(20_000);

  it("ships its fonts and the logo", () => {
    for (const asset of [SUMMARY_FONT_REGULAR, SUMMARY_FONT_BOLD, SUMMARY_LOGO]) expect(fs.existsSync(asset), asset).to.equal(true);
  });

  it("numbers its pages in the reader's language", async () => {
    expect(await textOf(await renderCaseSummaryToPdf(buildCaseSummaryDocument(input())))).to.match(/Page 1 of \d/);
    const ko = await textOf(await renderCaseSummaryToPdf(buildCaseSummaryDocument(input({ lang: "ko", tenantCode: "KR" }))));
    expect(ko).to.match(/\d쪽 중 1쪽/);
  });

  it("renders an English summary with its sections and the disclaimer", async () => {
    const pdf = await renderCaseSummaryToPdf(buildCaseSummaryDocument(input()));
    expect(pdf.subarray(0, 5).toString()).to.equal("%PDF-");
    const text = await textOf(pdf);
    for (const expected of ["Deposit not returned", "AI-written · check it against what you said", "AI SUMMARY PARAGRAPH", "Questions for a lawyer", "The deposit was £1,200", "It isn't legal advice."]) {
      expect(text).to.include(expected);
    }
  });

  it("draws Korean text", async () => {
    const pdf = await renderCaseSummaryToPdf(
      buildCaseSummaryDocument(
        input({
          lang: "ko",
          tenantCode: "KR",
          title: "전세 보증금 반환",
          ukJurisdiction: null,
          notes: "집주인이 보증금을 돌려주지 않습니다.",
          intake: intake({ goals: [{ id: "g", text: "보증금 전액을 돌려받고 싶습니다", sources: [CHAT] }] }),
        }),
      ),
    );
    const text = await textOf(pdf);
    for (const expected of ["전세 보증금 반환", "집주인이 보증금을 돌려주지 않습니다.", "보증금 전액을 돌려받고 싶습니다", "법률 자문이 아닙니다."]) {
      expect(text).to.include(expected);
    }
  });

  it("runs a long summary onto more pages without losing items", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: `f${i}`, text: `Fact number ${i} with enough words to wrap across the line at least once or twice`, sources: [CHAT] }));
    const text = await textOf(await renderCaseSummaryToPdf(buildCaseSummaryDocument(input({ intake: intake({ facts: many }) }))));
    expect(text).to.include("Fact number 0 ");
    expect(text).to.include("Fact number 119 ");
  });
});
