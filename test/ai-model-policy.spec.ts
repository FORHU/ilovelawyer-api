import "mocha";
import { expect } from "chai";
import {
  assertModelAllowedForPersona,
  isDeepSeekModel,
  KoreanClientDeepSeekBlockedError,
} from "../src/constants/ai-model-policy.constants";

describe("Korean client model policy", () => {
  it("recognizes DeepSeek model IDs case-insensitively", () => {
    expect(isDeepSeekModel("DeepSeek-Reasoner")).to.equal(true);
    expect(isDeepSeekModel("gpt-5.6-luna")).to.equal(false);
  });

  it("rejects DeepSeek for the Korean intake and shared auto personas", () => {
    for (const persona of ["intake_kr", "auto"]) {
      expect(() => assertModelAllowedForPersona(persona, "deepseek-reasoner")).to.throw(KoreanClientDeepSeekBlockedError);
    }
  });

  it("keeps DeepSeek configurable for Korean lawyer workspaces", () => {
    expect(() => assertModelAllowedForPersona("legal_kr", "deepseek-reasoner")).not.to.throw();
  });
});
