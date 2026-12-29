/** Law & Precedent's AI suggestions: the reply parser and the check that keeps only citations the
 * official source has (no live Chat Wonder or citation service — both are monkeypatched). */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import { extractAuthoritySuggestions } from "../src/utils/case-authority-parse";
import CaseAuthorityAiSvc, { buildAuthoritySuggestionPrompt } from "../src/services/case-authority-ai.service";
import CitationCheckSvc from "../src/services/citation-check.service";

const block = (rows: unknown) => `Here you are.\n[AUTHORITIES]\n${JSON.stringify(rows)}\n[/AUTHORITIES]`;

describe("extractAuthoritySuggestions", () => {
  it("returns null when the block is missing or not an array", () => {
    expect(extractAuthoritySuggestions("no block here", 2)).to.equal(null);
    expect(extractAuthoritySuggestions("[AUTHORITIES]{}[/AUTHORITIES]", 2)).to.equal(null);
  });

  it("returns an empty list for an empty array", () => {
    expect(extractAuthoritySuggestions(block([]), 2)).to.deep.equal([]);
  });

  it("keeps valid rows, maps the ground to a 0-based index and drops bad ones", () => {
    const out = extractAuthoritySuggestions(block([
      { ground: 1, kind: "statute", citation: "Housing Act 2004, s 213", title: "Housing Act 2004", stance: "ON_POINT", rationale: "Deposit protection duty" },
      { ground: 2, kind: "CASE", citation: "[2013] EWCA Civ 1", stance: "ADVERSE" },
      { ground: 3, kind: "CASE", citation: "[2020] UKSC 1" },
      { ground: 1, kind: "TREATY", citation: "X" },
      { ground: 1, kind: "CASE", citation: "" },
    ]), 2)!;
    expect(out).to.have.length(2);
    expect(out[0]).to.deep.include({ groundIndex: 0, kind: "STATUTE", stance: "STATUTE", citation: "Housing Act 2004, s 213" });
    expect(out[1]).to.deep.include({ groundIndex: 1, kind: "CASE", stance: "ADVERSE", title: null });
  });

  it("never gives a case the STATUTE stance, and caps each ground at two", () => {
    const out = extractAuthoritySuggestions(block([
      { ground: 1, kind: "CASE", citation: "A", stance: "STATUTE" },
      { ground: 1, kind: "CASE", citation: "B" },
      { ground: 1, kind: "CASE", citation: "C" },
      { ground: 1, kind: "CASE", citation: "a" },
    ]), 1)!;
    expect(out.map((r) => r.citation)).to.deep.equal(["A", "B"]);
    expect(out[0].stance).to.equal("ON_POINT");
  });
});

describe("buildAuthoritySuggestionPrompt", () => {
  it("numbers the grounds and asks for the [AUTHORITIES] block", () => {
    const prompt = buildAuthoritySuggestionPrompt([{ label: "Deposit not protected", detail: null }, { label: "Deductions", detail: "Landlord bears it" }], "UK", "England and Wales");
    expect(prompt).to.contain("1. Deposit not protected");
    expect(prompt).to.contain("2. Deductions (Landlord bears it)");
    expect(prompt).to.contain("[AUTHORITIES]");
  });
});

describe("CaseAuthorityAiSvc.verify", () => {
  const original = CitationCheckSvc.resolveAuthority;
  afterEach(() => { (CitationCheckSvc as any).resolveAuthority = original; });

  it("keeps only citations the source resolves, pinned to their ground", async () => {
    (CitationCheckSvc as any).resolveAuthority = async (citation: string) =>
      citation === "Housing Act 2004, s 213"
        ? { lawId: "law-1", confidence: 0.9, authority: { lawId: "law-1", title: "Housing Act 2004", jurisUrl: "u" } }
        : citation === "Throws"
          ? Promise.reject(new Error("down"))
          : { lawId: null, confidence: null, authority: null };
    const rows = await CaseAuthorityAiSvc.verify(
      [
        { groundIndex: 0, kind: "STATUTE", stance: "STATUTE", citation: "Housing Act 2004, s 213", title: null, rationale: "r" },
        { groundIndex: 1, kind: "CASE", stance: "ON_POINT", citation: "Made up v Nobody [2099] UKSC 9", title: "Made up", rationale: null },
        { groundIndex: 1, kind: "CASE", stance: "ON_POINT", citation: "Throws", title: null, rationale: null },
      ],
      [{ id: "g1" }, { id: "g2" }],
      "UK",
    );
    expect(rows).to.deep.equal([
      { kind: "STATUTE", stance: "STATUTE", title: "Housing Act 2004", citation: "Housing Act 2004, s 213", rationale: "r", findingId: "g1", resolvedLawId: "law-1" },
    ]);
  });
});
