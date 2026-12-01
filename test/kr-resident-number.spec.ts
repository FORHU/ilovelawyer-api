import { expect } from "chai";
import { maskResidentNumbers } from "../src/utils/kr-resident-number";

describe("Korean resident registration number masking", () => {
  it("masks both formats and preserves dates, unrelated numbers, boundaries and other tenants", () => {
    const source = "900101-1234568 0002293234568 990229-1234568 000229-1234568 1234567890123 010-1234-5678 19001011234568";
    expect(maskResidentNumbers(source, "KR")).to.equal("900101-******* 000229******* 990229-1234568 000229-1234568 1234567890123 010-1234-5678 19001011234568");
    for (const tenant of ["UK", "PH"]) expect(maskResidentNumbers(source, tenant)).to.equal(source);
  });
});
