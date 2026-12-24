/** KR citation links resolved through the real KR Library provider (DB-backed, MCP stubbed with
 * the captured answers in test/fixtures/kr-law, made-up ids 9999xxxx removed afterwards). */
import fs from "fs";
import path from "path";
import { expect } from "chai";
import { describe, it, after, beforeEach, afterEach } from "mocha";
import prisma from "../src/lib/prisma";
import * as KoreanLawMcp from "../src/utils/korean-law-mcp";
import { findKrCitations, resolveKrCitation, rewriteKrCitationLinks } from "../src/utils/kr-citation-links";

const fixture = (name: string) => fs.readFileSync(path.join(__dirname, "fixtures", "kr-law", name), "utf8");
const testIds = (text: string) => text.replace(/\[(\d{6})\]/g, "[9999$1]");

describe("KR citations resolved through the KR Library", () => {
  const original = KoreanLawMcp.callKoreanLawTool;

  beforeEach(() => {
    (KoreanLawMcp as any).callKoreanLawTool = async (name: string) => {
      if (name === "search_law") return fixture("search-law.txt").replace("MST: 285279", "MST: 99990285279");
      if (name === "search_decisions") return testIds(fixture("search-decisions.txt"));
      throw new KoreanLawMcp.KoreanLawMcpUnavailableError("no answer stubbed");
    };
  });
  afterEach(() => {
    (KoreanLawMcp as any).callKoreanLawTool = original;
  });
  after(async () => {
    const rows = await prisma.law.findMany({ where: { jurisSourceId: { startsWith: "kr:" } }, select: { id: true, jurisSourceId: true } });
    const ours = rows.filter((r) => /^kr:(?:prec:9999|law:9999)/.test(r.jurisSourceId));
    await prisma.lawBrowsePage.deleteMany({ where: { jurisIds: { hasSome: ours.map((r) => r.jurisSourceId) } } });
    await prisma.law.deleteMany({ where: { id: { in: ours.map((r) => r.id) } } });
  });

  it("opens a statute citation at its article, by exact statute name", async () => {
    const [citation] = findKrCitations("「근로기준법」 제23조제1항");
    const r = await resolveKrCitation(citation!);
    expect(r).to.include({ category: "REPUBLIC_ACT", section: "제23조" });
    const row = await prisma.law.findUnique({ where: { id: r!.routeId } });
    expect(row?.title).to.equal("근로기준법");
  });

  it("does not link a statute the search only matched in part", async () => {
    const [citation] = findKrCitations("「근로기준법 시행세칙」 제2조");
    expect(await resolveKrCitation(citation!)).to.equal(null);
  });

  it("finds a decision by its case number, Supreme Court and lower court alike", async () => {
    for (const [text, number] of [
      ["대법원 2023두54914", "2023두54914"],
      ["서울행정법원 2025구합53785", "서울행정법원-2025-구합-53785"],
    ] as const) {
      const [citation] = findKrCitations(text);
      const r = await resolveKrCitation(citation!);
      expect(r?.category, text).to.equal("JURISPRUDENCE");
      const row = await prisma.law.findUnique({ where: { id: r!.routeId } });
      expect(row?.caseNumber).to.equal(number);
    }
  });

  it("writes Library links into the answer", async () => {
    const r = await rewriteKrCitationLinks("「근로기준법」 제23조와 대법원 2023두54914 판결을 보십시오.");
    expect(r.rewrittenCount).to.equal(2);
    expect(r.content).to.match(/^\[「근로기준법」 제23조\]\(\/homepage\/library\/laws\/[^)]+\?category=kr-legislation&section=%EC%A0%9C23%EC%A1%B0\)와 /);
    expect(r.content).to.match(/\[대법원 2023두54914\]\(\/homepage\/library\/laws\/[^)]+\?category=kr-case-law\) 판결/);
  });
});
