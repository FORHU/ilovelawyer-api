import { expect } from "chai";
import { describe, it } from "mocha";
import type { NextFunction, Request, Response } from "express";
import type { CaseIntake } from "../src/types/client-intake";
import { withAppLanguage } from "../src/context/app-language";
import { buildIntakePrompt, parseIntakeReply } from "../src/utils/client-intake-extract";
import { shownIntake } from "../src/utils/intake-people";
import { isFaithful, isShownTitle, linesToTranslate, shownTitle, titleToTranslate, translateFile, translationLanguage } from "../src/utils/intake-translation";

const inApp = <T>(language: string, run: () => T): T => {
  let result!: T;
  withAppLanguage({ headers: { "x-app-language": language } } as unknown as Request, {} as Response, (() => { result = run(); }) as NextFunction);
  return result;
};
const source = { kind: "CLIENT" as const, messageId: "m1", documentId: null, documentName: null, page: null, quote: "I was moved to another team" };
const item = (id: string, text: string, display?: string) => ({ id, text, sources: [source], ...(display && { display }) });
const file = () => {
  const people = [{ ...item("p1", "team leader"), name: "Kim Min-su", role: "team leader" }, { ...item("p2", "witness"), name: "colleague", role: "witness" }];
  const event = { ...item("e1", "The client was transferred."), date: "2026-03-02", datePrecision: "DAY" as const };
  return {
    storyLanguage: "en", generatedAt: null, status: "READY", updates: { allowed: true, leftToday: 5 }, summary: "The client reports harassment.", people,
    timeline: [event], facts: [item("f1", "I was moved to another team", "The client was moved to another team.")], goals: [item("g1", "An apology")], concerns: [],
    questionsForLawyer: [], deadlines: [], missing: [{ id: "m", question: "Who approved the transfer?", why: "It shows who decided." }],
    conflicts: [{ id: "c", description: "The dates differ.", sources: [source] }], storySoFar: [], completeness: null,
    formFields: { parties: people.slice(0, 1), witnesses: people.slice(1), typeOfAction: ["Employment"], venue: "Pangyo", timeline: [event],
      clientGoals: [item("g1", "An apology")], relationship: [item("r1", "Employee and employer")], roleAndTerms: [], reasonGiven: [], missing: [] },
  } as unknown as CaseIntake;
};

describe("the KR Overview in the app's language (#932)", () => {
  it("applies on the KR site only, to the languages its app has", () => {
    expect(inApp("ko", () => ["KR", "UK", "PH"].map(translationLanguage))).to.deep.equal(["ko", null, null]);
    expect(inApp("tl", () => translationLanguage("KR"))).to.equal(null);
    expect(translationLanguage("KR")).to.equal(null);
  });

  it("changes only the words: ids, sources, dates, names, order and who plays which part stay", () => {
    const original = file();
    const lines = linesToTranslate(original, "ko");
    expect(lines).to.include.members(["The client reports harassment.", "team leader", "Pangyo", "Who approved the transfer?", "It shows who decided.", "The dates differ.", "colleague"]);
    // The client's own words are what a citation points at. The app shows the case wording.
    expect(lines).to.include("The client was moved to another team.").and.not.include("I was moved to another team");
    expect(lines).to.not.include("Kim Min-su");
    const korean = translateFile(original, Object.fromEntries(lines.map((line, i) => [line, `번역 ${i}`])), "ko");
    const shape = (f: CaseIntake) => JSON.parse(JSON.stringify([f.people, f.timeline, f.facts, f.missing, f.conflicts, f.formFields], (key, value) =>
      ["text", "display", "role", "question", "why", "description", "venue", "kind", "name"].includes(key) ? undefined : value));
    expect(shape(korean)).to.deep.equal(shape(original));
    expect(korean.people.map(p => p.name)).to.deep.equal(["Kim Min-su", `번역 ${lines.indexOf("colleague")}`]);
    expect(korean.people.map(p => p.kind)).to.deep.equal(["unknown", "witness"]);
    expect(linesToTranslate(korean, "ko")).to.be.empty;
    expect(original).to.deep.equal(file());
  });

  it("shows a line with no translation as it was written, and leaves Korean lines alone", () => {
    const partly = translateFile(file(), { "An apology": "사과" }, "ko");
    expect([partly.goals[0]!.text, partly.summary]).to.deep.equal(["사과", "The client reports harassment."]);
    expect(linesToTranslate({ ...file(), summary: "의뢰인은 괴롭힘을 신고했습니다." }, "ko")).to.not.include("의뢰인은 괴롭힘을 신고했습니다.");
  });

  it("says an unnamed person has no name in the app's language, whatever words their part is translated with", () => {
    const people = [{ ...item("p", "landlord"), name: "Landlord", role: "landlord" }];
    const shown = shownIntake(translateFile({ ...file(), people } as CaseIntake, { Landlord: "집주인", landlord: "임대인" }, "ko"));
    expect(shown.people.map(p => [p.name, p.role])).to.deep.equal([["집주인", "이름 미상"]]);
  });

  it("refuses a translation that is in the wrong language or loses a figure", () => {
    const pairs: [string, string, "en" | "ko", boolean][] = [
      ["The deposit was 8,000,000 won.", "보증금은 800만 원이었습니다.", "ko", true],
      ["The deposit was 8 million won.", "보증금은 8,000,000원이었습니다.", "ko", true],
      ["The deposit was 8,000,000 won.", "보증금은 80만 원이었습니다.", "ko", false],
      ["보증금은 1억 2,000만 원입니다.", "The deposit is 120,000,000 won.", "en", true],
      ["보증금은 1억 2,000만 원입니다.", "The deposit is 12,000,000 won.", "en", false],
      ["9월 15일에 해고되었습니다.", "The client was dismissed on 15 September.", "en", true],
      ["9월 15일에 해고되었습니다.", "The client was dismissed on 16 September.", "en", false],
      ["3개월 동안 근무했습니다.", "The client worked there for three months.", "en", true],
      ["The client was moved on 2 March 2026 at 10:30.", "의뢰인은 2026년 3월 2일 10시 30분에 이동했습니다.", "ko", true],
      ["근로기준법 제23조에 따른 정당한 이유가 없었습니다.", "There was no just cause under Article 23 of the Labor Standards Act.", "en", true],
      ["The client cites Article 76-2.", "의뢰인은 제76조의2를 인용합니다.", "ko", true],
      ["민법 750조 1항", "Article 750(1) of the Civil Act", "en", true],
      ["Work starts at 9:00 AM and ends at 18:00.", "근무는 오전 9시에 시작해 오후 6시에 끝납니다.", "ko", true],
      ["Work starts at 9:00 AM.", "근무는 오전 10시에 시작합니다.", "ko", false],
      ["2026.03.02 전보", "Transferred on March 2, 2026", "en", true],
      ["3월 2일 전보", "Transferred on February 3", "en", false],
      ["3천5백만 원을 빌려주었습니다.", "The client lent 35 million won.", "en", true],
      ["The client lent 35 million won.", "의뢰인은 3천 500만 원을 빌려주었습니다.", "ko", true],
      ["매출은 1조 2,000억 원입니다.", "Revenue is 1.2 trillion won.", "en", true],
      ["500만 원을 냈습니다.", "The client paid 5 million won, about 50 million in all.", "en", false],
      ["삼백만 원을 냈습니다.", "The client paid 3 million won.", "en", true],
      ["삼백만 원을 냈습니다.", "The client paid 30 million won.", "en", false],
      ["The client lent 10 million won.", "의뢰인은 천만 원을 빌려주었습니다.", "ko", true],
      ["500만 원을 냈습니다.", "The client paid 5 million dollars.", "en", false],
      ["5월 임금을 받지 못했습니다.", "The client did not receive May wages.", "en", true],
      ["3~5월 임금을 받지 못했습니다.", "The client did not receive wages from March to May.", "en", true],
      ["합의금은 300~350만 원입니다.", "The settlement is 3 to 3.5 million won.", "en", true],
      ["The settlement is 3 to 3.5 million won.", "합의금은 300만~350만 원입니다.", "ko", true],
      ["2026.3.에 입사했습니다.", "The client joined in March 2026.", "en", true],
      ["'26년 3월에 입사했습니다.", "The client joined in March 2026.", "en", true],
      ["9시에 출근했습니다.", "The client arrived at 9 o'clock.", "en", true],
      ["오전 9시에 출근했습니다.", "The client arrived at 9 p.m.", "en", false],
      ["The client worked from 9 a.m. to 9 p.m.", "의뢰인은 오전 9시부터 오후 9시까지 근무했습니다.", "ko", true],
      ["300 만 원을 냈습니다.", "The client paid 3 million won.", "en", true],
      ["The client paid 3 million won.", "300 만 원을 냈습니다.", "ko", true],
      ["50 만원을 냈습니다.", "The client paid 500,000 won.", "en", true],
      ["The client paid 500,000 won.", "50 만원을 냈습니다.", "ko", true],
      ["2 억 원입니다.", "It is 200 million won.", "en", true],
      ["It is 200 million won.", "2 억 원입니다.", "ko", true],
      ["1억 2천 만 원입니다.", "It is 120 million won.", "en", true],
      ["It is 120 million won.", "1억 2천 만 원입니다.", "ko", true],
      ["5 천만 원입니다.", "It is 50 million won.", "en", true],
      ["It is 50 million won.", "5 천만 원입니다.", "ko", true],
      ["1억 이천만 원입니다.", "It is 120 million won.", "en", true],
      ["It is 120 million won.", "1억 이천만 원입니다.", "ko", true],
      ["몇 천만 원을 잃었습니다.", "The client lost tens of millions of won.", "en", true],
      ["The client lost tens of millions of won.", "몇 천만 원을 잃었습니다.", "ko", true],
      ["2024년에 300만 원, 2025년에 500만 원을 빌려주었습니다.", "The client lent 3 million won in 2024 and 5 million won in 2025.", "en", true],
      ["The client lent 3 million won in 2024 and 5 million won in 2025.", "2024년에 300만 원, 2025년에 500만 원을 빌려주었습니다.", "ko", true],
      ["3월 2일에 200만 원, 3월 15일에 300만 원을 냈습니다.", "The client paid 2 million won on March 2 and 3 million won on March 15.", "en", true],
      ["The client paid 2 million won on March 2 and 3 million won on March 15.", "3월 2일에 200만 원, 3월 15일에 300만 원을 냈습니다.", "ko", true],
      ["100만~200만 원 사이입니다.", "It is between 1 and 2 million won.", "en", true],
      ["It is between 1 and 2 million won.", "100만~200만 원 사이입니다.", "ko", true],
      ["3,000불을 보냈습니다.", "The client sent 3,000 dollars.", "en", true],
      ["The client sent 3,000 dollars.", "3,000불을 보냈습니다.", "ko", true],
      ["3천불을 보냈습니다.", "The client sent $3,000.", "en", true],
      ["The client sent $3,000.", "3천불을 보냈습니다.", "ko", true],
      ["오후 2시~5시에 만났습니다.", "They met from 2 to 5 p.m.", "en", true],
      ["They met from 2 to 5 p.m.", "오후 2시~5시에 만났습니다.", "ko", true],
      ["오전 9시부터 11시까지 회의했습니다.", "The meeting ran from 9 to 11 a.m.", "en", true],
      ["The meeting ran from 9 to 11 a.m.", "오전 9시부터 11시까지 회의했습니다.", "ko", true],
      ["9~18시 근무입니다.", "Work runs from 9 a.m. to 6 p.m.", "en", true],
      ["Work runs from 9 a.m. to 6 p.m.", "9~18시 근무입니다.", "ko", true],
      ["몇 백만 원을 냈습니다.", "The client paid several million won.", "en", true],
      ["오전 9시부터 6시까지 근무했습니다.", "The client worked from 9 a.m. to 6 p.m.", "en", true],
      ["The client worked from 9 a.m. to 6 p.m.", "오전 9시부터 6시까지 근무했습니다.", "ko", true],
      ["오전 11시부터 1시까지 회의했습니다.", "The meeting ran from 11 a.m. to 1 p.m.", "en", true],
      ["The meeting ran from 11 a.m. to 1 p.m.", "오전 11시부터 1시까지 회의했습니다.", "ko", true],
      ["오후 10시부터 2시까지 일했습니다.", "The client worked from 10 p.m. to 2 a.m.", "en", true],
      ["The client worked from 10 p.m. to 2 a.m.", "오후 10시부터 2시까지 일했습니다.", "ko", true],
      ["오전 9시부터 오후 2시까지 일했습니다.", "The client worked from 9 to 2 p.m.", "en", true],
      ["The client worked from 9 to 2 p.m.", "오전 9시부터 오후 2시까지 일했습니다.", "ko", true],
      ["오전 9~10시에 만났습니다.", "They met between 9 and 10 a.m.", "en", true],
      ["They met between 9 and 10 a.m.", "오전 9~10시에 만났습니다.", "ko", true],
      ["2-3시에 만났습니다.", "They met at 2-3 o'clock.", "en", true],
      ["They met at 2-3 o'clock.", "2-3시에 만났습니다.", "ko", true],
      ["1~2시경 만났습니다.", "They met around 1 to 2 o'clock.", "en", true],
      ["They met around 1 to 2 o'clock.", "1~2시경 만났습니다.", "ko", true],
      ["보수 백만 원을 받았습니다.", "The client received pay of 1 million won.", "en", true],
      ["The client received pay of 1 million won.", "보수 백만 원을 받았습니다.", "ko", true],
      ["교수 천만 원, 접수 이백만 원", "Professor 10 million won, filing 2 million won", "en", true],
      ["Professor 10 million won, filing 2 million won", "교수 천만 원, 접수 이백만 원", "ko", true],
      ["300불입니다.", "It is $300.", "en", true],
      ["It is $300.", "300불입니다.", "ko", true],
      ["3월 10일부터 오후 5시까지", "From March 10 to 5 p.m.", "en", true],
      ["직원 이 원장에게 말했습니다.", "An employee told the director.", "en", true],
      ["1년간 근무했습니다.", "The client worked there for a year.", "en", true],
      ["The client worked there for 3 months with 2 colleagues.", "의뢰인은 세 달 동안 동료 두 명과 근무했습니다.", "ko", true],
      ["The client worked there for 3 months.", "의뢰인은 5개월 동안 근무했습니다.", "ko", false],
      ["15일 안에 답해야 합니다.", "The client must reply within fifteen days.", "en", true],
      ["The office is 100 m away.", "사무실은 100미터 거리에 있습니다.", "ko", true],
      ["The client may appeal.", "의뢰인은 이의를 제기할 수 있습니다.", "ko", true],
      ["The lease ended in May 2025.", "임대차는 2025년 5월에 끝났습니다.", "ko", true],
      ["The lease ended in May 2025.", "임대차는 2025년 6월에 끝났습니다.", "ko", false],
      ["The client was moved.", "The client was moved.", "ko", false],
      ["의뢰인은 이동했습니다.", "의뢰인은 이동했습니다.", "en", false],
      ["The **2 March** hearing", "**3월 2일 심문", "ko", false],
      ["The client was moved.", "  ", "ko", false],
    ];
    for (const [line, translation, language, expected] of pairs) expect(isFaithful(line, translation, language), `${line} -> ${translation}`).to.equal(expected);
  });

  describe("the case title", () => {
    const suggested = { caseName: "Workplace harassment", titleTranslations: { source: "Workplace harassment", en: "Workplace harassment", ko: "직장 내 괴롭힘" } };

    it("shows an AI-suggested title in the app's language", () => {
      expect(["ko", "en"].map(l => inApp(l, () => shownTitle(suggested, "KR")))).to.deep.equal(["직장 내 괴롭힘", "Workplace harassment"]);
      expect(shownTitle(suggested, "KR")).to.equal("Workplace harassment");
      expect(inApp("ko", () => shownTitle(suggested, "UK"))).to.equal("Workplace harassment");
    });

    it("never translates one the client typed, or one from before this", () => {
      for (const row of [{ ...suggested, caseName: "My case against Hanbit" }, { caseName: "Old case", titleTranslations: null }]) {
        expect(inApp("ko", () => shownTitle(row, "KR"))).to.equal(row.caseName);
        expect(titleToTranslate(row, "ko")).to.equal(null);
        expect(isShownTitle(row, "직장 내 괴롭힘")).to.equal(false);
      }
      expect(isShownTitle(suggested, "직장 내 괴롭힘")).to.equal(true);
      expect(titleToTranslate({ caseName: "A", titleTranslations: { source: "A", en: "A" } }, "ko")).to.equal("A");
    });

    it("is asked for in both languages on KR alone", () => {
      const prompt = (titleAlsoIn?: "ko") => buildIntakePrompt({ tenantCode: titleAlsoIn ? "KR" : "UK", caseDetails: { title: "t", caseAreas: [], ukJurisdiction: null, outsideUk: false, where: null, side: null, notes: null },
        parties: [], messages: [], documents: [], documentExcerpts: "", attachedDocumentCount: 0, today: "2026-12-28", language: "en", suggestFrom: [{ code: "EMPLOYMENT", name: "Employment" }], titleAlsoIn });
      expect(prompt("ko")).to.include('"suggestedTitleAlso": ""').and.include("the same title in Korean");
      expect(prompt()).to.not.include("suggestedTitleAlso");
      const read = parseIntakeReply(JSON.stringify({ summary: "S", suggestedTitle: "Harassment", suggestedTitleAlso: "“직장 내 괴롭힘”" }), [], [{ id: "m", role: "user", text: "x", at: new Date() }]);
      expect(read?.suggestedTitleAlso).to.equal("직장 내 괴롭힘");
    });
  });
});
