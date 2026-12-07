import { expect } from "chai";
import { buildDamagesEstimatePrompt } from "../src/constants/damages-extract.constants";
import { describe, it } from "mocha";
import {
  getRedTeamPromptBuilder,
  getCaseFindingPromptBuilder,
  getCaseOutlookPromptBuilder,
  getCaseReconstructionPromptBuilder,
  getCaseStrategyPromptBuilder,
  getClaimExtractPromptBuilder,
  getCrossExaminationPromptBuilder,
  getMindMapDocumentsPromptBuilder,
  getMindMapExpandPromptBuilder,
  getMissingEvidencePromptBuilder,
  getSourceAnalysisPromptTemplate,
  getChatTitlePromptBuilder,
  getDamagesExtractPromptBuilder,
  getWitnessExtractPromptBuilder,
  getWitnessScoringPromptBuilder,
} from "../src/legal/prompt-registry";
import { extractClaims } from "../src/utils/claim-extract-parse";
import { extractWitnesses } from "../src/utils/witness-extract-parse";
import { extractDamageHeads } from "../src/utils/damages-extract-parse";

const emptyRedTeamData = {
  caseName: "Test Case",
  parties: [],
  legalIssues: [],
  weaknesses: [],
  documents: [],
  timeline: [],
  contradictions: [],
  witnesses: [],
  damages: [],
};
const docs = [{ id: "d1", name: "Exhibit A" }];

describe("Prompt builder jurisdiction selection", () => {
  it("PH tenant's red-team prompt is PH-framed and excludes UK framing", () => {
    const prompt = getRedTeamPromptBuilder("PH")(emptyRedTeamData);
    expect(prompt).to.include("Philippine");
    expect(prompt).to.not.include("England & Wales");
  });

  it("UK tenant's red-team prompt is UK-framed and excludes PH framing", () => {
    const prompt = getRedTeamPromptBuilder("UK")(emptyRedTeamData);
    expect(prompt).to.include("England & Wales");
    expect(prompt).to.not.include("Philippine");
    expect(prompt).to.include("LEGAL_REVIEW_REQUIRED");
  });

  it("case-finding, case-reconstruction, and case-strategy prompts diverge by jurisdiction", () => {
    expect(getCaseFindingPromptBuilder("PH")(docs)).to.include("Philippine");
    expect(getCaseFindingPromptBuilder("UK")(docs)).to.include("England & Wales");

    expect(getCaseReconstructionPromptBuilder("PH")(docs)).to.include("Philippine");
    expect(getCaseReconstructionPromptBuilder("UK")(docs)).to.include("England & Wales");

    expect(getCaseStrategyPromptBuilder("PH")(docs)).to.include("Philippine");
    expect(getCaseStrategyPromptBuilder("UK")(docs)).to.include("England & Wales");
  });

  it("preserves the shared output block contract across jurisdictions (parsers depend on this)", () => {
    for (const jurisdiction of ["PH", "UK"] as const) {
      const prompt = getCaseFindingPromptBuilder(jurisdiction)(docs);
      expect(prompt).to.include("[LEGAL_ISSUES]");
      expect(prompt).to.include("[DEFENSE_STRATEGY]");
    }
  });

  it("damages-extract prompts diverge by jurisdiction but share the [DAMAGES] contract", () => {
    const data = { caseName: "Cruz v. Acme", existingHeads: [], documents: [{ id: "d1", name: "Payslip", text: "Salary: P27,000" }] };
    const ph = getDamagesExtractPromptBuilder("PH")(data);
    const uk = getDamagesExtractPromptBuilder("UK")(data);
    expect(ph).to.include("Philippines").and.to.include("13th month pay");
    expect(uk).to.include("United Kingdom").and.to.include("injury to feelings");
    for (const prompt of [ph, uk]) {
      expect(prompt).to.include("[DAMAGES]").and.to.include("[/DAMAGES]");
      expect(prompt).to.include("Never multiply or add up a figure yourself");
      expect(prompt).to.include('"calculation"').and.to.include("even when no figure is given");
      expect(prompt).to.include('"estimate" is required for every DAMAGE').and.to.include("shown to the lawyer as an AI estimate");
    }
    expect(uk).to.include("a basic award and a compensatory award");
    expect(ph).to.include("illegal dismissal — backwages");
  });

  it("damages estimate prompt asks for every listed damage in an [ESTIMATES] block", () => {
    const prompt = buildDamagesEstimatePrompt({
      caseName: "Bennett v. Meridian",
      venue: "England and Wales",
      heads: [{ title: "Notice pay", description: null, quote: "You will receive 12 weeks' notice." }],
      documents: [{ id: "D1", name: "Letter.pdf", text: "..." }],
    });
    expect(prompt).to.include("- Notice pay (claimed in: \"You will receive 12 weeks' notice.\")");
    expect(prompt).to.include("none may be left out").and.to.include("[ESTIMATES]").and.to.include("--- DOCUMENT D1 | name: Letter.pdf ---");
  });

  it("source-analysis prompt template diverges by jurisdiction", () => {
    expect(getSourceAnalysisPromptTemplate("PH")).to.include("Philippine");
    expect(getSourceAnalysisPromptTemplate("UK")).to.include("England & Wales");
  });

  it("chat title prompt diverges by jurisdiction", () => {
    expect(getChatTitlePromptBuilder("PH")("test message")).to.include("Philippine");
    // Since 2b2007b4 (Case.ukJurisdiction) the UK title prompt says "UK", not "England & Wales":
    // a UK case may be England & Wales, Scotland or Northern Ireland.
    const uk = getChatTitlePromptBuilder("UK")("test message");
    expect(uk).to.include("UK legal consultation");
    expect(uk).to.not.include("Philippine");
  });

  it("throws rather than silently falling back for an unmapped jurisdiction", () => {
    // @ts-expect-error deliberately unsupported
    expect(() => getRedTeamPromptBuilder("SG")).to.throw(/No red-team prompt builder configured/);
  });
});

describe("Korean Terminal prompt contracts", () => {
  const quote = "임대인은 보증금 1,000,000원을 받았다.";
  const koreaDocs = [{ id: "D1", name: "합성 계약서.pdf", text: quote }];
  const caseName = "합성 임대차";
  const builds: [string, (language?: string) => string][] = [
    ["LEGAL_ISSUES", (language) => getCaseFindingPromptBuilder("KR")(koreaDocs, null, null, language)],
    ["CASE_OUTLOOK", (language) => getCaseOutlookPromptBuilder("KR")({ docs: koreaDocs, contradictions: [], deadlines: [], findings: [], openRisks: [], language: language ?? "" })],
    ["NARRATIVE", (language) => getCaseReconstructionPromptBuilder("KR")(koreaDocs, null, language)],
    ["STRATEGY", (language) => getCaseStrategyPromptBuilder("KR")(koreaDocs, null, language)],
    ["MISSING_EVIDENCE", (language) => getMissingEvidencePromptBuilder("KR")(koreaDocs, [], null, language)],
    ["MINDMAP", (language) => getMindMapDocumentsPromptBuilder("KR")({ docs: koreaDocs, findings: [], keyDates: [], strategy: [], language: language ?? "" })],
    ["MINDMAP_CHILDREN", (language) => getMindMapExpandPromptBuilder("KR")({ node: { label: "보증금" }, path: [], siblings: [], existingChildren: [], count: 2, documents: koreaDocs }, language)],
    ["ARGUMENTS", (language) => getRedTeamPromptBuilder("KR")(emptyRedTeamData, language)],
    ["CLAIMS", (language) => getClaimExtractPromptBuilder("KR")({ caseName, documents: koreaDocs, existingClaims: [] }, language)],
    ["DAMAGES", (language) => getDamagesExtractPromptBuilder("KR")({ caseName, documents: koreaDocs, existingHeads: [] }, language)],
    ["WITNESSES", (language) => getWitnessExtractPromptBuilder("KR")({ caseName, documents: koreaDocs, existingWitnesses: [] }, language)],
    ["SCORES", (language) => getWitnessScoringPromptBuilder("KR")({ caseName, witnesses: [], timeline: [] }, language)],
    ["CROSS_EXAMINATION", (language) => getCrossExaminationPromptBuilder("KR")({
      caseName, witness: { name: "김가람", role: null, summary: null },
      documents: [{ handle: "D1", name: koreaDocs[0].name, text: quote }], contradictions: [], credibilityPoints: [],
    }, null, language)],
  ];
  for (const [tag, build] of builds) {
    it(`keeps the ${tag} contract in Korean and with an English override`, () => {
      for (const [locale, language] of [[undefined, "Korean"], ["en-GB", "English"]] as const) {
        expect(build(locale)).to.include("South Korean").and.to.include(`[${tag}]`).and.to.include(`[/${tag}]`)
          .and.to.include(`Write generated prose in ${language}`).and.to.include("Copy source quotations verbatim");
      }
    });
  }

  it("keeps Korean quotes as written in English-language extraction and drops wrong quotes and foreign document IDs", () => {
    const texts = new Map([["D1", quote]]);
    const rows = [
      { title: "Deposit recovery", name: "김가람", kind: "DAMAGE", amount: 1000000, documentId: "D1", quote },
      { title: "Wrong quote", name: "Wrong quote", kind: "DAMAGE", amount: 1000000, documentId: "D1", quote: "The landlord returned the deposit." },
      { title: "Wrong document", name: "Wrong document", kind: "DAMAGE", amount: 1000000, documentId: "D2", quote },
    ];
    const reply = (tag: string, data: unknown[]) => `[${tag}]${JSON.stringify(data)}[/${tag}]`;
    const parsers = {
      CLAIMS: (body: string) => extractClaims(body, texts),
      WITNESSES: (body: string) => extractWitnesses(body, texts),
      DAMAGES: (body: string) => extractDamageHeads(body, texts, koreaDocs),
    };
    for (const [tag, parse] of Object.entries(parsers)) {
      const parsed = parse(reply(tag, rows));
      expect(parsed).to.have.length(1);
      expect(parsed?.[0]).to.include({ documentId: "D1", quote });
      expect(parse(reply(tag, []))).to.deep.equal([]);
      expect(parse("")).to.equal(undefined);
    }
  });
});
