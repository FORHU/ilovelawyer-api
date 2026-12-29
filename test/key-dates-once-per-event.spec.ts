import { expect } from "chai";
import { describe, it } from "mocha";
import { oncePerEvent } from "../src/utils/case-strategy-parse";

const row = (title: string, date: string, documentId: string) => ({ title, date, documentId, pageNumber: null });

describe("oncePerEvent", () => {
  it("keeps one row for the same event on the same date from several documents", () => {
    const dates = [
      row("임대차 계약 종료일", "2026-02-28", "lease"),
      row("임대차계약 종료일.", "2026-02-28", "demand"),
      row("열쇠 반환", "2026-02-28", "reply"),
      row("임대차 계약 종료일", "2027-02-28", "reply"),
    ];
    expect(oncePerEvent(dates).map((d) => `${d.date} ${d.title} ${d.documentId}`)).to.deep.equal([
      "2026-02-28 임대차 계약 종료일 lease",
      "2026-02-28 열쇠 반환 reply",
      "2027-02-28 임대차 계약 종료일 reply",
    ]);
  });
});
