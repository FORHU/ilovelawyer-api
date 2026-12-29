import { expect } from "chai";
import { describe, it } from "mocha";
import { extractFacts, findContradictions } from "../src/utils/fact-extract";
import { buildContradictionPrompt } from "../src/constants/contradiction-scan.constants";

const values = (text: string) => extractFacts(text).map((f) => `${f.kind}:${f.value}`);

describe("extractFacts on Korean documents", () => {
  it("reads Korean dates", () => {
    expect(values("임대차 기간은 2024년 3월 1일부터 2026년 2월 28일까지로 한다.")).to.deep.equal([
      "date:2024-03-01",
      "date:2026-02-28",
    ]);
    expect(values("열쇠는 2026. 3. 5. 반환하였다.")).to.deep.equal(["date:2026-03-05"]);
  });

  it("reads won amounts, with 만 and 억, and not words that start with 원", () => {
    expect(values("보증금 금 120,000,000원, 월 차임 1,200만 원, 위약금 2억원, ₩500,000")).to.deep.equal([
      "amount:500000",
      "amount:120000000",
      "amount:12000000",
      "amount:200000000",
    ]);
    expect(values("원고는 원심 판결에 불복한다.")).to.deep.equal([]);
  });

  it("finds a lease end date that two Korean documents state differently", () => {
    const lease = { documentId: "lease", facts: extractFacts("계약 종료일: 2026년 2월 28일") };
    const reply = { documentId: "reply", facts: extractFacts("계약은 2026년 4월 30일 종료되었습니다.") };
    const hits = findContradictions(lease, reply);
    expect(hits.map((h) => [h.kind, h.leftValue, h.rightValue])).to.deep.equal([["date_mismatch", "2026-02-28", "2026-04-30"]]);
  });
});

describe("buildContradictionPrompt", () => {
  it("has the model compare every listed document, not one alone", () => {
    const prompt = buildContradictionPrompt([
      { id: "a", name: "lease.pdf" },
      { id: "b", name: "reply.pdf" },
    ]);
    expect(prompt).to.include("compare every document with each of the others");
  });
});
