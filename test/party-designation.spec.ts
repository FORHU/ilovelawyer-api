import { expect } from "chai";
import { describe, it } from "mocha";
import { partyDesignationFor } from "../src/utils/party-designation";
import CaseSvc from "../src/services/case.service";

describe("partyDesignationFor", () => {
  it("puts the stored designations in UK terms on the UK site", () => {
    expect(partyDesignationFor("Petitioner / Plaintiff", "UK")).to.equal("Claimant / Applicant");
    expect(partyDesignationFor("Respondent / Defendant", "UK")).to.equal("Defendant / Respondent");
    expect(partyDesignationFor("Intervenor / Third-Party", "UK")).to.equal("Third Party / Intervener");
  });

  it("keeps the stored value on PH and KR", () => {
    for (const tenant of ["PH", "KR"]) {
      expect(partyDesignationFor("Petitioner / Plaintiff", tenant)).to.equal("Petitioner / Plaintiff");
      expect(partyDesignationFor("Respondent / Defendant", tenant)).to.equal("Respondent / Defendant");
    }
  });

  it("passes a free-text designation through unchanged", () => {
    expect(partyDesignationFor("Opposing party", "UK")).to.equal("Opposing party");
    expect(partyDesignationFor("Petitioner / Plaintiff", null)).to.equal("Petitioner / Plaintiff");
  });

  it("gives the AI a UK case's parties in UK terms", () => {
    const record = {
      caseName: "Deposit claim",
      caseAreas: [],
      parties: [
        { name: "Sam Tenant", designation: "Petitioner / Plaintiff" },
        { name: "Daniel Landlord", designation: "Respondent / Defendant" },
      ],
    } as unknown as Parameters<typeof CaseSvc.formatForAiContext>[0];
    const uk = CaseSvc.formatForAiContext(record, [], "UK");
    expect(uk).to.contain("- Sam Tenant (Claimant / Applicant)");
    expect(uk).to.contain("- Daniel Landlord (Defendant / Respondent)");
    expect(CaseSvc.formatForAiContext(record, [], "PH")).to.contain("- Sam Tenant (Petitioner / Plaintiff)");
  });
});
