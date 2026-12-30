/** Law & Precedent suggestions are redone only when what they are made from changed. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { authorityInputKey } from "../src/services/case-authority-ai.service";

describe("CaseAuthorityAiSvc: input key", () => {
  const issues = [{ label: "Unprotected deposit", detail: "Housing Act 2004 s 213" }, { label: "Disrepair", detail: null }];

  it("is the same for the same issues and documents, whatever the case or document order", () => {
    const a = authorityInputKey(issues, "UK", "ENGLAND_WALES", ["d1", "d2"]);
    const b = authorityInputKey([{ label: " unprotected deposit ", detail: "Housing Act 2004 s 213" }, issues[1]], "UK", "ENGLAND_WALES", ["d2", "d1"]);
    expect(a).to.equal(b);
  });

  it("changes when an issue, the tenant, the UK jurisdiction or the documents change", () => {
    const base = authorityInputKey(issues, "UK", "ENGLAND_WALES", ["d1"]);
    expect(authorityInputKey([issues[0]], "UK", "ENGLAND_WALES", ["d1"])).not.to.equal(base);
    expect(authorityInputKey(issues, "PH", null, ["d1"])).not.to.equal(base);
    expect(authorityInputKey(issues, "UK", "SCOTLAND", ["d1"])).not.to.equal(base);
    expect(authorityInputKey(issues, "UK", "ENGLAND_WALES", ["d1", "d3"])).not.to.equal(base);
  });
});
