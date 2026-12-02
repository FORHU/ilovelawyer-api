import "mocha";
import { expect } from "chai";
import {
  assertModelAllowedForPersona,
  isDeepSeekModel,
  DeepSeekBlockedError,
} from "../src/constants/ai-model-policy.constants";
import { validatePolicy } from "../src/services/ai-model-policy.service";

describe("Korean and UK tenant model policy", () => {
  it("recognizes DeepSeek model IDs case-insensitively", () => {
    expect(isDeepSeekModel("DeepSeek-Reasoner")).to.equal(true);
    expect(isDeepSeekModel(" OpenRouter/DeepSeek/DeepSeek-Chat ")).to.equal(true);
    expect(isDeepSeekModel("gpt-5.6-luna")).to.equal(false);
  });

  it("rejects DeepSeek for Korean personas regardless of tenant", () => {
    for (const persona of ["intake_kr", "legal_kr"]) {
      expect(() => assertModelAllowedForPersona(persona, "deepseek-reasoner")).to.throw(DeepSeekBlockedError);
    }
  });

  it("does not block the generic 'auto' persona just for being 'auto'", () => {
    // "auto" is the untagged-chat fallback persona for every tenant, not Korean-specific --
    // only an actual KR/UK tenant (or a KR-specific persona) blocks DeepSeek, not the name "auto".
    expect(() => assertModelAllowedForPersona("auto", "deepseek-chat", "PH")).not.to.throw();
    expect(() => assertModelAllowedForPersona("auto", "deepseek-chat")).not.to.throw();
  });

  it("applies the Korean and UK tenant policy even to a newly introduced persona", () => {
    expect(() => assertModelAllowedForPersona("new-persona", "deepseek-chat", "KR")).to.throw(DeepSeekBlockedError);
    expect(() => assertModelAllowedForPersona("new-persona", "deepseek-chat", "UK")).to.throw(DeepSeekBlockedError);
    expect(() => assertModelAllowedForPersona("intake", "deepseek-chat", "PH")).not.to.throw();
  });

  it("rejects a DeepSeek model saved into a KR or UK tenant's approved-models policy", () => {
    for (const tenant of ["KR", "UK"] as const) {
      expect(() => validatePolicy(tenant, { clients: ["gpt-5.6-luna", "deepseek-chat"], lawyers: ["gpt-5.6-luna"] })).to.throw();
    }
  });

  it("still allows gpt-5.6-terra and gpt-6-luna in a KR or UK tenant's approved-models policy", () => {
    for (const tenant of ["KR", "UK"] as const) {
      const policy = validatePolicy(tenant, { clients: ["gpt-5.6-luna", "gpt-5.6-terra", "gpt-6-luna"], lawyers: ["gpt-5.6-luna"] });
      expect(policy.clients).to.include.members(["gpt-5.6-terra", "gpt-6-luna"]);
    }
  });
});
