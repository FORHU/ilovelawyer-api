import { expect } from "chai";
import { describe, it } from "mocha";
import { maskForAi, maskForAiDeep, maskPersonalNumbers, maskPhilippineIdNumbers } from "../src/utils/personal-number-mask";
import { runInAiMaskScope } from "../src/lib/ai-mask-scope";
import { maskResidentNumbers } from "../src/utils/kr-resident-number";

const counts = (text: string) => Object.fromEntries(maskPhilippineIdNumbers(text).hits.map((h) => [h.type, h.count]));

describe("PH ID number masking (feature 13)", () => {
  it("hides each ID type next to its label", () => {
    const cases: [string, string][] = [
      ["PhilSys Number: 1234-5678-9012", "PhilSys Number: [PhilSys number hidden]"],
      ["PSN 123456789012", "PSN [PhilSys number hidden]"],
      ["PCN: 1234 5678 9012 3456", "PCN: [PhilSys number hidden]"],
      ["TIN: 123-456-789", "TIN: [TIN hidden]"],
      ["TIN 123-456-789-000", "TIN [TIN hidden]"],
      ["Taxpayer Identification No. 123-456-789-00000", "Taxpayer Identification No. [TIN hidden]"],
      ["SSS No. 3401234567", "SSS No. [SSS number hidden]"],
      ["PhilHealth PIN: 071234567891", "PhilHealth PIN: [PhilHealth number hidden]"],
      ["Pag-IBIG MID No. 1234-5678-9012", "Pag-IBIG MID No. [Pag-IBIG MID hidden]"],
      ["HDMF 123456789012", "HDMF [Pag-IBIG MID hidden]"],
    ];
    for (const [input, expected] of cases) expect(maskPhilippineIdNumbers(input).text, input).to.equal(expected);
  });

  it("hides the written forms that need no label", () => {
    const out = maskPhilippineIdNumbers("Her numbers are 34-0123456-7, 07-123456789-1 and 123-456-789-000.");
    expect(out.text).to.equal("Her numbers are [SSS number hidden], [PhilHealth number hidden] and [TIN hidden].");
    expect(counts("34-0123456-7 and 34-0123456-8")).to.deep.equal({ SSS: 2 });
  });

  it("leaves G.R. numbers, case numbers, amounts, dates and phone numbers alone", () => {
    const text = [
      "G.R. No. 123456789012",
      "Civil Case No. 2024-12345",
      "PHP 1,234,567.89 and P 123456789",
      "on 2024-01-15",
      "call 0917 123 4567 or +63 917 123 4567",
      "Republic Act No. 10173",
      "mid-January, a pin of 1234",
    ].join("; ");
    expect(maskPhilippineIdNumbers(text).text).to.equal(text);
  });

  it("does not hide a labelled number of the wrong length", () => {
    expect(maskPhilippineIdNumbers("SSS 12345678901").text).to.equal("SSS 12345678901");
    expect(maskPhilippineIdNumbers("TIN 1234567890").text).to.equal("TIN 1234567890");
  });

  it("doesn't let a label reach a number on the next line", () => {
    expect(maskPhilippineIdNumbers("TIN\n123456789").text).to.equal("TIN\n123456789");
  });

  it("counts what it hid, never the values", () => {
    const result = maskPhilippineIdNumbers("TIN 123-456-789, TIN 987-654-321 and SSS 34-0123456-7");
    expect(result.hits.map(({ type, count }) => ({ type, count }))).to.deep.include.members([{ type: "TIN", count: 2 }, { type: "SSS", count: 1 }]);
    expect(JSON.stringify(result.hits)).not.to.contain("123");
  });

  it("keeps KR's rule unchanged and does nothing for UK", () => {
    const kr = "900101-1234568 and TIN 123-456-789";
    expect(maskPersonalNumbers(kr, "KR").text).to.equal(maskResidentNumbers(kr, "KR"));
    expect(maskPersonalNumbers(kr, "KR").hits).to.deep.equal([{ type: "KR_RESIDENT", count: 1 }]);
    expect(maskPersonalNumbers("TIN 123-456-789", "UK").text).to.equal("TIN 123-456-789");
    expect(maskPersonalNumbers("TIN 123-456-789", "PH", { ph: false }).text).to.equal("TIN 123-456-789");
  });

  describe("maskForAi", () => {
    it("hides PH numbers for PH and for an unknown tenant, not for UK", () => {
      expect(maskForAi("TIN 123-456-789", "PH")).to.equal("TIN [TIN hidden]");
      expect(maskForAi("TIN 123-456-789")).to.equal("TIN [TIN hidden]");
      expect(maskForAi("TIN 123-456-789", "UK")).to.equal("TIN 123-456-789");
      expect(maskForAi("900101-1234568", "KR")).to.equal("900101-*******");
    });

    it("follows the firm's switch and tallies hits in the active scope", () => {
      const tally = new Map();
      const out = runInAiMaskScope({ tenantCode: "PH", tally }, () => [maskForAi("SSS 34-0123456-7"), maskForAi("TIN 123-456-789", "PH")]);
      expect(out).to.deep.equal(["SSS [SSS number hidden]", "TIN [TIN hidden]"]);
      expect(Object.fromEntries(tally)).to.deep.equal({ SSS: 1, TIN: 1 });

      const off = runInAiMaskScope({ tenantCode: "PH", phIdMasking: false }, () => maskForAi("TIN 123-456-789", "PH"));
      expect(off).to.equal("TIN 123-456-789");
      const ukScope = runInAiMaskScope({ tenantCode: "UK" }, () => maskForAi("TIN 123-456-789"));
      expect(ukScope).to.equal("TIN 123-456-789");
    });

    it("counts each number once per scope, however many AI calls carry it", () => {
      // One chat turn sends the message to the reply and to the title, and the title again later.
      const tally = new Map();
      runInAiMaskScope({ tenantCode: "PH", tally }, () => {
        maskForAi("TIN 123-456-789 and TIN 123 456 789, SSS 34-0123456-7");
        maskForAi("Title: TIN 123-456-789, SSS 34-0123456-7");
        maskForAi("TIN 987-654-321");
      });
      expect(Object.fromEntries(tally)).to.deep.equal({ TIN: 2, SSS: 1 });
      // A new scope (the next turn) counts afresh.
      const next = new Map();
      runInAiMaskScope({ tenantCode: "PH", tally: next }, () => maskForAi("TIN 123-456-789"));
      expect(Object.fromEntries(next)).to.deep.equal({ TIN: 1 });
      // A call made with the tally switched off (the title prompt) still masks, and counts nothing.
      const quiet = new Map();
      const out = runInAiMaskScope({ tenantCode: "PH", tally: quiet }, () =>
        runInAiMaskScope({ tally: undefined }, () => maskForAi("TIN 123-456-789")),
      );
      expect(out).to.equal("TIN [TIN hidden]");
      expect(quiet.size).to.equal(0);
    });

    it("maskForAiDeep masks strings in plain objects and arrays and keeps other values", () => {
      const date = new Date(0);
      const out = maskForAiDeep({ state: { note: "TIN 123-456-789", n: 3, at: date }, list: ["SSS 34-0123456-7"] }, "PH");
      expect(out).to.deep.equal({ state: { note: "TIN [TIN hidden]", n: 3, at: date }, list: ["SSS [SSS number hidden]"] });
      expect(out.state.at).to.equal(date);
    });
  });
});
