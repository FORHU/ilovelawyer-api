import { strict as assert } from "node:assert";
import { describe, it } from "mocha";
import { isFaithfulStep, isRunFinished, shownStep, stepLanguage } from "../src/utils/trace-translation";

const step = (summary: string, over: object = {}) => ({ type: "action", summary, createdAt: new Date(), ...over });

describe("AI Reasoning steps in the app's language (#943)", () => {
  it("reads a step's language off its own words, not a tool name, a link or a quoted question", () => {
    for (const [text, language] of [
      ["Read the lease.", "en"],
      ["임대차 계약서를 읽었습니다.", "ko"],
      ["'search_korean_precedents'로 검색함", "ko"],
      ["https://www.law.go.kr/precedents/search 확인", "ko"],
      ["The user asked: “보증금을 돌려받을 수 있나요? 계약은 끝났습니다.”", "en"],
      ["질문: \"Can I get the deposit back after the lease ends?\"", "ko"],
      ["“보증금을 돌려받을 수 있나요?”", "ko"],
      ["Searched 대법원 decisions on lease deposits.", "en"],
      // The lawyer's question and the sources follow the assistant's own line.
      ["A new question was received.\n\nPersona: Korean Legal AI — 14 tool(s) available.\n\n임대차 계약이 끝났는데 집주인이 보증금 8천만 원을 돌려주지 않습니다. 어떻게 해야 하나요?", "en"],
      ["The lease ended.\n\nSources behind it:\n• 대법원 2019. 3. 14. 선고 2018다255648 판결 — 임대차 종료 후 보증금 반환 의무", "en"],
      ["Searched for: 주택임대차보호법 제3조 대항력 요건 판례", "en"],
      ["The user asked '보증금을 돌려받을 수 있나요? 계약은 끝났습니다.' again.", "en"],
      ["Samsung Electronics America와 Global Holdings International의 계약서를 확인했습니다.", "ko"],
      ["Microsoft OneDrive에서 Lease Agreement Final.pdf 파일을 읽었습니다.", "ko"],
      ["Lease Agreement of Global Holdings International 문서를 확인했습니다.", "ko"],
      ["Checked Supreme Court decision 2019다12345.", "en"],
      // Korean names in English sentences, and the other way round.
      ["Searched for precedents on 손해배상책임.", "en"],
      ["Your claim rests on 민법 제390조, 채무불이행 책임.", "en"],
      ["Checked the rules on 위임 and 해임.", "en"],
      ["Reviewed the statement of 김영임.", "en"],
      ["Read the contract with LG전자 for the deposit terms.", "en"],
      ["Checked KB국민은행 records for the transfer.", "en"],
      ["The AI Basic Act (AI기본법) applies to this service.", "en"],
      ["The tenant can claim under 주택임대차보호법 제3조의3 (임차권등기명령).", "en"],
      ["주택임대차보호법 제3조 says the tenant has 대항력.", "en"],
      ["'search_korean_law' completed. Found 3 result(s), including 주택임대차보호법 제3조의2 보증금의 회수.", "en"],
      ["Lease Agreement 확인 중", "ko"],
      ["OneDrive 파일 검색 결과: Lease Agreement Final.pdf", "ko"],
      ["NDA (Non-Disclosure Agreement) 및 MSA (Master Services Agreement) 검토", "ko"],
      ["AI 모델이 Samsung Electronics America Inc. and Global Holdings 계약서를 검토하고 있어요", "ko"],
      ["Reading the file: 계약서를 확인했습니다.", "ko"],
      // An English step can end on a Korean noun that ends like a Korean step (음, 함, 됨).
      ["Searched precedents on 층간소음.", "en"],
      ["Checked the warranty terms on 제조물 결함", "en"],
      ["Looked up the rules for 기한의 이익 상실 and 해제됨", "en"],
      ["관련 판례를 검색함", "ko"],
      ["보증금 반환 판례 검색 완료됨.", "ko"],
      ["Lease Agreement Final.pdf 확인 결과 해당 조항 없음", "ko"],
    ]) assert.equal(stepLanguage(text!), language, text);
  });

  it("shows a step as saved, translated, or still waiting", () => {
    assert.deepEqual(shownStep(step("Read the lease."), "en"), { summary: "Read the lease.", waiting: false });
    assert.deepEqual(shownStep(step("Read the lease."), "ko"), { summary: "Read the lease.", waiting: true });
    assert.deepEqual(shownStep(step("Read the lease.", { translations: { ko: "계약서를 읽었습니다." } }), "ko"), { summary: "계약서를 읽었습니다.", waiting: false });
    assert.deepEqual(shownStep(step("계약서를 읽었습니다.", { summaryLanguage: "ko", translations: { en: "Read the lease." } }), "en"), { summary: "Read the lease.", waiting: false });
    // What chat-wonder says wins over the text, and a line with no words needs nothing.
    assert.equal(shownStep(step("GPT, Claude, OpenAI 사용", { summaryLanguage: "ko" }), "ko").waiting, false);
    assert.equal(shownStep(step("1 / 3"), "ko").waiting, false);
  });

  it("puts the closing entry's label in the app's language, on old runs too", () => {
    const saved = "계약서를 근거로 판단했습니다.\n\nSources behind it:\n• 임대차 계약서 — 보증금 조항";
    const closing = step(saved, { type: "explanation" });
    assert.equal(shownStep(closing, "ko").summary, "계약서를 근거로 판단했습니다.\n\n근거 자료:\n• 임대차 계약서 — 보증금 조항");
    assert.equal(shownStep(step("Based on it.\n\n근거 자료:\n• Lease — deposit", { type: "explanation" }), "en").summary, "Based on it.\n\nSources behind it:\n• Lease — deposit");
    assert.equal(shownStep(step(saved), "ko").summary, saved);
  });

  it("counts a run as finished at its closing entry, or a minute after its last step", () => {
    const now = Date.now();
    const old = step("a", { createdAt: new Date(now - 61_000) }), fresh = step("b", { createdAt: new Date(now - 5_000) });
    assert.equal(isRunFinished([old, fresh], now), false);
    assert.equal(isRunFinished([old], now), true);
    assert.equal(isRunFinished([old, { ...fresh, type: "explanation" }], now), true);
  });

  it("refuses a translation in the wrong language, or that lost a tool name or a figure", () => {
    const ok = (from: string, to: string, language: "ko" | "en" = "ko") => assert(isFaithfulStep(from, to, language), `${from} -> ${to}`);
    const no = (from: string, to: string, language: "ko" | "en" = "ko") => assert(!isFaithfulStep(from, to, language), `${from} -> ${to}`);
    ok("Used 'get_case_document' to read the lease.", "'get_case_document'로 임대차 계약서를 읽었습니다.");
    ok("Checked Article 618 of the Civil Act.", "민법 제618조를 확인했습니다.");
    ok("Compared two decisions from March 2, 2026.", "2026년 3월 2일 판결 두 건을 비교했습니다.");
    ok("The deposit is ₩8,000,000.", "보증금은 8,000,000원입니다.");
    ok("보증금은 800만 원입니다.", "The deposit is 8 million won.", "en");
    ok("대법원 2019다12345 판결을 확인했습니다.", "Checked Supreme Court decision 2019다12345.", "en");
    ok("배상액은 13조 원입니다.", "The damages are 13 trillion won.", "en");
    no("민법 제618조를 확인했습니다.", "Checked the Civil Act.", "en");
    for (const [from, to, language] of [
      ["손해배상책임에 관한 판례를 찾았습니다.", "Found precedents on 손해배상책임.", "en"],
      ["The hearing is at 15:30.", "심리는 오후 3시 30분입니다.", "ko"],
      ["The hearing is at 2:30 p.m.", "심리는 오후 2시 반입니다.", "ko"],
      ["The deposit is ₩50,000,000.", "보증금은 5,000만 원입니다.", "ko"],
      ["Read the original text of Article 618.", "제618조 원문을 읽었습니다.", "ko"],
      ["Checked Articles 618 and 623.", "제618조와 제623조를 확인했습니다.", "ko"],
      ["2024년 천안지원 판결을 확인했습니다.", "Checked the 2024 Cheonan branch court decision.", "en"],
    ] as const) ok(from, to, language);
    for (const [from, to, language] of [
      ["The deposit is 8 million won.", "보증금은 8억 원입니다.", "ko"],
      ["보증금은 800만 원입니다.", "The deposit is 80 million won.", "en"],
      ["보증금은 800만 원입니다.", "The deposit is due.", "en"],
      ["Checked Article 7 of the Act.", "법 제9조를 확인했습니다.", "ko"],
      ["Dated March 2.", "5월 9일자입니다.", "ko"],
      ["민법 제618조 원문을 읽었습니다.", "Read the text of the Civil Act.", "en"],
    ] as const) no(from, to, language);
    ok("Dated 2026-03-02.", "2026년 3월 2일자입니다.");
    no("Read the lease.", "Read the lease.");
    no("Read the lease.", " ");
    no("Used 'get_case_document' to read the lease.", "사건 문서 도구로 계약서를 읽었습니다.");
    no("Checked Article 618 of the Civil Act.", "민법 제681조를 확인했습니다.");
    no("대법원 2019다12345 판결을 확인했습니다.", "Checked a Supreme Court decision.", "en");
  });
});
