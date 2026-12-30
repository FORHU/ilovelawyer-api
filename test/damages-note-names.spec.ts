import { expect } from "chai";
import { describe, it } from "mocha";
import { groupedWonAmounts, namedHandles } from "../src/utils/case-document-handles";

const docs = [
  { id: "D1", name: "임대차계약서.pdf" },
  { id: "D2", name: "임대인 회신.pdf" },
];

describe("damages notes for the lawyer", () => {
  it("names the documents the model cited by handle", () => {
    expect(namedHandles("D1의 보증금과 [D2]의 반환 거절에 따라", docs)).to.equal("임대차계약서의 보증금과 임대인 회신의 반환 거절에 따라");
    expect(namedHandles("based on D1 and D9", docs)).to.equal("based on 임대차계약서 and D9");
  });

  it("groups won figures written without separators", () => {
    expect(groupedWonAmounts("보증금 300000000원에 연 5%를 적용, 12000000 원")).to.equal("보증금 300,000,000원에 연 5%를 적용, 12,000,000 원");
    expect(groupedWonAmounts("2026년 300,000원 999원")).to.equal("2026년 300,000원 999원");
  });
});
