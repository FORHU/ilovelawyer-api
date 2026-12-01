import "mocha";
import { expect } from "chai";
import {
  assertModelAllowedForPersona,
  isDeepSeekModel,
  KoreanClientDeepSeekBlockedError,
} from "../src/constants/ai-model-policy.constants";

describe("Korean tenant model policy", () => {
  it("recognizes DeepSeek model IDs case-insensitively", () => {
    expect(isDeepSeekModel("DeepSeek-Reasoner")).to.equal(true);
    expect(isDeepSeekModel(" OpenRouter/DeepSeek/DeepSeek-Chat ")).to.equal(true);
    expect(isDeepSeekModel("gpt-5.6-luna")).to.equal(false);
  });

  it("rejects DeepSeek for both Korean personas and legacy shared auto", () => {
    for (const persona of ["intake_kr", "legal_kr", "auto"]) {
      expect(() => assertModelAllowedForPersona(persona, "deepseek-reasoner")).to.throw(KoreanClientDeepSeekBlockedError);
    }
  });

  it("applies the Korean tenant policy even to a newly introduced persona", () => {
    expect(() => assertModelAllowedForPersona("new-persona", "deepseek-chat", "KR")).to.throw(KoreanClientDeepSeekBlockedError);
    for (const site of ["PH", "UK"]) {
      expect(() => assertModelAllowedForPersona("auto", "deepseek-chat", site)).to.throw(KoreanClientDeepSeekBlockedError);
      expect(() => assertModelAllowedForPersona("intake", "deepseek-chat", site)).not.to.throw();
    }
  });
});
