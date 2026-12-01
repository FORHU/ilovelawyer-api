import { expect } from "chai";
import { validatePolicy, OPENAI_MODELS } from "../src/services/ai-model-policy.service";
import { publishedNoticeVersion } from "../src/constants/auth.constants";
import { metadataOnly, retentionDays } from "../src/utils/logger";

describe("three-market pilot data controls", () => {
  it("permits PH lawyer approval separately and keeps the KR and fallback constraints", () => {
    const input = { clients: OPENAI_MODELS, lawyers: [...OPENAI_MODELS, "deepseek-chat"] };
    expect(validatePolicy("PH", input)).to.deep.equal(input);
    expect(() => validatePolicy("KR", input)).to.throw();
    expect(() => validatePolicy("UK", { ...input, clients: ["unlisted"] })).to.throw();
    expect(() => validatePolicy("PH", { ...input, lawyers: ["deepseek-chat"] })).to.throw();
  });
  it("redacts a nested KR intake marker, Gmail headers and upstream errors", () => {
    const marker = "월세 테스트 마커";
    const log = metadataOnly().transform({ level: "error", message: "Chat Wonder turn", sessionId: "local",
      upstream: { user_input: marker, case_document_texts: [{ text: marker }], messages: [{ message: marker }], subject: marker }, err: new Error(marker) });
    expect(JSON.stringify(log)).to.contain("local").and.not.contain(marker);
    expect(retentionDays("14")).to.equal(14);
    expect(() => retentionDays("15")).to.throw();
  });
  it("selects the published notice by site and audience", () => {
    const saved = process.env.PRIVACY_NOTICE_VERSION_KR_CLIENT;
    try {
      process.env.PRIVACY_NOTICE_VERSION_KR_CLIENT = "test-kr-client";
      expect(publishedNoticeVersion("USER", "KR")).to.equal("test-kr-client");
      expect(publishedNoticeVersion("USER", "PH")).not.to.equal("test-kr-client");
      expect(publishedNoticeVersion("LAWYER", "KR")).not.to.equal("test-kr-client");
    } finally { if (saved === undefined) delete process.env.PRIVACY_NOTICE_VERSION_KR_CLIENT; else process.env.PRIVACY_NOTICE_VERSION_KR_CLIENT = saved; }
  });
});
