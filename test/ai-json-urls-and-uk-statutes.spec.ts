/** Two causes found on UK dev, Dec 30: a URL inside an AI JSON block made the block unreadable
 * (the old tidy-up cut every line at "//"), and UK statutes cited as "Housing Act 2004, s 213"
 * never resolved, so Law & Precedent kept none of its suggestions. No live services: the UK
 * lookups and LawRepo are patched on their CommonJS module objects. */
import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import { parseAiJson, tidyJsonOutsideStrings } from "../src/utils/response-parser";
import { readCaseFindings } from "../src/utils/case-finding-parse";
import CitationCheckSvc, { ukCaseCitationForResolver } from "../src/services/citation-check.service";
import * as ukResolution from "../src/utils/uk-citation-resolution";
import LawRepo from "../src/repositories/law.repository";

type Patch = [object, string, unknown];
const restores: Patch[] = [];
function patch(patches: Patch[]) {
  for (const [target, key, value] of patches) {
    restores.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  }
}
afterEach(() => {
  while (restores.length) {
    const [target, key, value] = restores.pop()!;
    (target as any)[key] = value;
  }
});

describe("AI JSON with URLs in it", () => {
  const multiLine = `[
  {"label": "Was the deposit protected?", "sourceLabel": "https://www.legislation.gov.uk/ukpga/2004/34/section/213", "detail": "s 213 // 30 days"},
  {"label": "Were the deductions justified?", "sourceLabel": null}
]`;

  it("keeps a URL and a // inside a string", () => {
    expect(parseAiJson(multiLine)).to.deep.equal([
      { label: "Was the deposit protected?", sourceLabel: "https://www.legislation.gov.uk/ukpga/2004/34/section/213", detail: "s 213 // 30 days" },
      { label: "Were the deductions justified?", sourceLabel: null },
    ]);
  });

  it("still drops comments and trailing commas outside strings", () => {
    expect(JSON.parse(tidyJsonOutsideStrings('[ // list\n {"a": "x,]"}, /* note */ {"b": 1},\n]'))).to.deep.equal([{ a: "x,]" }, { b: 1 }]);
    expect(JSON.parse(tidyJsonOutsideStrings('[{"a": 1} {"b": "}{"}]'))).to.deep.equal([{ a: 1 }, { b: "}{" }]);
  });

  it("quotes a bare word value, and leaves true, false, null and numbers alone", () => {
    expect(parseAiJson('[{"label": "Was the deposit protected?", "status": OPEN,\n "burden": CLAIMANT, "ok": true, "x": null, "n": 3}]')).to.deep.equal([
      { label: "Was the deposit protected?", status: "OPEN", burden: "CLAIMANT", ok: true, x: null, n: 3 },
    ]);
    expect(parseAiJson('[{"label": "time: OPEN at 10", "status": "OPEN"}]')).to.deep.equal([{ label: "time: OPEN at 10", status: "OPEN" }]);
  });

  it("reads a Legal Issues block whose status is a bare word", () => {
    const reply = '[LEGAL_ISSUES]\n[\n  {"label": "Was the deposit protected?", "sourceLabel": null, "status": OPEN\n  },\n  {"label": "Were the deductions justified?", "status": CONTESTED}\n]\n[/LEGAL_ISSUES]';
    const { findings, problems } = readCaseFindings(reply);
    expect(findings?.map((f) => [f.label, f.tag])).to.deep.equal([
      ["Was the deposit protected?", "OPEN"],
      ["Were the deductions justified?", "CONTESTED"],
    ]);
    expect(problems.map((p) => p.category)).to.not.include("LEGAL_ISSUE");
  });

  it("reads a Legal Issues block that cites a URL", () => {
    const reply = `[LEGAL_ISSUES]\n${multiLine}\n[/LEGAL_ISSUES]\n[WEAKNESSES]\n[]\n[/WEAKNESSES]`;
    const { findings, problems } = readCaseFindings(reply);
    expect(findings?.filter((f) => f.category === "LEGAL_ISSUE").map((f) => f.label)).to.deep.equal([
      "Was the deposit protected?",
      "Were the deductions justified?",
    ]);
    expect(problems.map((p) => p.category)).to.not.include("LEGAL_ISSUE");
  });

  it("takes a list wrapped in an object", () => {
    const { findings } = readCaseFindings('[LEGAL_ISSUES]\n{"legal_issues": [{"label": "Was the deposit protected?"}]}\n[/LEGAL_ISSUES]');
    expect(findings?.map((f) => f.label)).to.deep.equal(["Was the deposit protected?"]);
  });

  it("logs why a body didn't parse without its text", () => {
    const { problems } = readCaseFindings('[LEGAL_ISSUES]\n[{"label": "Sam Taylor\'s deposit" "detail": "see https://example.org"}]\n[/LEGAL_ISSUES]');
    const p = problems.find((x) => x.category === "LEGAL_ISSUE")!;
    expect(p).to.include({ reason: "not_json", startsWith: "[", hasUrl: true });
    expect(p.parseError).to.be.a("string").and.not.include("Sam Taylor");
  });
});

describe("UK statutes as the AI cites them", () => {
  it("looks a statute up by its title and keeps the section", async () => {
    const asked: string[] = [];
    patch([
      [ukResolution, "resolveUkLegislationTitleToLaw", async (label: string) => (asked.push(label), { lawId: "law-1", confidence: 0.9 })],
      [ukResolution, "resolveUkCitationToLaw", async () => { throw new Error("should not be asked"); }],
      [LawRepo, "findById", async () => ({ id: "law-1", title: "Housing Act 2004", jurisUrl: "https://www.legislation.gov.uk/ukpga/2004/34" })],
    ]);
    const r = await CitationCheckSvc.resolveAuthority("Housing Act 2004, s 213", "UK");
    expect(asked).to.deep.equal(["Housing Act 2004, s 213"]);
    expect(r).to.include({ lawId: "law-1", ukSection: "213" });
  });

  it("falls back to the citation resolver for a case, or a statute the title search misses", async () => {
    const resolved: string[] = [];
    patch([
      [ukResolution, "resolveUkLegislationTitleToLaw", async () => null],
      [ukResolution, "resolveUkCitationToLaw", async (c: string) => (resolved.push(c), { lawId: "law-2", confidence: 1, section: null })],
      [LawRepo, "findById", async () => ({ id: "law-2", title: "x", jurisUrl: "y" })],
    ]);
    await CitationCheckSvc.resolveAuthority("Superstrike Ltd v Rodrigues [2013] EWCA Civ 669", "UK");
    await CitationCheckSvc.resolveAuthority("Deregulation Act 2015, s 30", "UK");
    expect(resolved).to.deep.equal(["[2013] EWCA Civ 669", "Deregulation Act 2015, s 30"]);
  });

  it("gives the citation resolver a case's citation without its name", () => {
    expect(ukCaseCitationForResolver("Superstrike Ltd v Rodrigues [2013] EWCA Civ 669")).to.equal("[2013] EWCA Civ 669");
    expect(ukCaseCitationForResolver("Suurpere v Nice [2011] EWHC 2003 (QB)")).to.equal("[2011] EWHC 2003 (QB)");
    expect(ukCaseCitationForResolver("Charalambous v Ng [2014] EWCA Civ 1604, [2015] 1 WLR 3018")).to.equal("[2014] EWCA Civ 1604");
    expect(ukCaseCitationForResolver("Caparo Industries plc v Dickman [1990] 2 AC 605")).to.equal("[1990] 2 AC 605");
    expect(ukCaseCitationForResolver("[2022] UKSC 34")).to.equal("[2022] UKSC 34");
    expect(ukCaseCitationForResolver("SI 2015/1392")).to.equal("SI 2015/1392");
  });
});
