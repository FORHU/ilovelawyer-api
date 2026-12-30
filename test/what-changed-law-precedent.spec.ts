/** "What changed" said nothing about Law & Precedent (UK dev, Dec 30: Regenerate on Legal Issues
 * brought in a Court of Appeal case and the modal listed only the legal issues). Law & Precedent's
 * AI authorities are now compared around Legal Issues' Regenerate and the refresh's own step. */
import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import { countChanges, diffLawPrecedent } from "../src/utils/case-change-delta";
import CaseChangeRun from "../src/services/case-change-run.service";
import CaseChangeSummaryRepo from "../src/repositories/case-change-summary.repository";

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

const statute = (citation: string) => ({ kind: "STATUTE", title: "Housing Act 2004", citation });
const superstrike = { kind: "CASE", title: "Superstrike Ltd v Rodrigues", citation: "[2013] EWCA Civ 669" };

describe("diffLawPrecedent", () => {
  it("names authorities added and removed, a case with its name", () => {
    const d = diffLawPrecedent([statute("Housing Act 2004, s 214"), statute("Housing Act 1988, s 21")], [statute("Housing Act 2004, s 214"), superstrike]);
    expect(d).to.deep.equal({
      status: "changed",
      added: ["Superstrike Ltd v Rodrigues [2013] EWCA Civ 669"],
      removed: ["Housing Act 1988, s 21"],
    });
    expect(countChanges({ lawPrecedent: d })).to.equal(2);
  });

  it("counts the same citation once, on whatever ground, and nothing when the list is the same", () => {
    const d = diffLawPrecedent([statute("Housing Act 2004, s 214")], [statute("Housing Act 2004, s 214"), statute("Housing Act 2004, s 214")]);
    expect(d).to.deep.equal({ status: "unchanged", added: [], removed: [] });
    expect(diffLawPrecedent([], [statute("Housing Act 2004, s 213"), statute("Housing Act 2004, s 213 ")]).added).to.deep.equal(["Housing Act 2004, s 213"]);
  });

  it("doesn't repeat a case name the citation already holds", () => {
    const d = diffLawPrecedent([], [{ kind: "CASE", title: "Superstrike Ltd v Rodrigues", citation: "Superstrike Ltd v Rodrigues [2013] EWCA Civ 669" }]);
    expect(d.added).to.deep.equal(["Superstrike Ltd v Rodrigues [2013] EWCA Civ 669"]);
  });
});

describe("CaseChangeRun.regenerate with a second pane", () => {
  it("saves both panes in one summary", async () => {
    let saved: any;
    patch([[CaseChangeSummaryRepo, "create", async (row: unknown) => void (saved = row)]]);
    let authorities = [statute("Housing Act 2004, s 214")];
    let findings = [{ category: "LEGAL_ISSUE", label: "Was the deposit protected?" }];
    await CaseChangeRun.regenerate(
      "case-1",
      "user-1",
      "findings",
      async () => findings,
      async () => {
        findings = [{ category: "LEGAL_ISSUE", label: "Was the deposit protected in time?" }];
        authorities = [statute("Housing Act 2004, s 214"), superstrike];
      },
      (before, after) => ({ status: "changed", byCategory: { LEGAL_ISSUE: { added: [after[0].label], removed: [before[0].label], rerated: [] } }, category: "LEGAL_ISSUE" }),
      { pane: "lawPrecedent", read: async () => authorities, diff: diffLawPrecedent },
    );
    expect(saved.reason).to.equal("regenerate");
    expect(saved.perPaneDeltas.lawPrecedent).to.deep.equal({ status: "changed", added: ["Superstrike Ltd v Rodrigues [2013] EWCA Civ 669"], removed: [] });
    expect(saved.perPaneDeltas.findings.category).to.equal("LEGAL_ISSUE");
    expect(saved.totalChanges).to.equal(3);
  });
});
