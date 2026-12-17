/** Which language the decision records and reasoning explanation are written in, and that the
 * chat send route accepts the UI language it is derived from. No database: the case language
 * lookup is stubbed on CaseRepo.
 */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import CaseRepo from "../src/repositories/case.repository";
import { resolveAnalysisLanguage } from "../src/utils/case-analysis-language";
import { sendMessageSchema } from "../src/validation/chat.validation";

describe("resolveAnalysisLanguage", () => {
  const original = CaseRepo.findLanguage;
  afterEach(() => {
    (CaseRepo as any).findLanguage = original;
  });

  const stubCaseLanguage = (language: string | null) => {
    (CaseRepo as any).findLanguage = async () => (language === null ? null : { language });
  };

  it("uses the UI language when the client sent one, whatever the tenant or case say", async () => {
    stubCaseLanguage("en");
    expect(await resolveAnalysisLanguage({ uiLanguage: "ko", caseId: "c1", tenantCode: "KR" })).to.equal("ko");
    expect(await resolveAnalysisLanguage({ uiLanguage: "tl", tenantCode: "PH" })).to.equal("tl");
  });

  it("falls back to a KR case's own language when the client sent none", async () => {
    stubCaseLanguage("ko");
    expect(await resolveAnalysisLanguage({ caseId: "c1", tenantCode: "KR" })).to.equal("ko");
  });

  it("leaves non-KR tenants without a UI language undecided, so chat-wonder keeps reply_language", async () => {
    stubCaseLanguage("ko");
    expect(await resolveAnalysisLanguage({ caseId: "c1", tenantCode: "UK" })).to.equal(undefined);
    expect(await resolveAnalysisLanguage({ tenantCode: "KR" })).to.equal(undefined);
  });

  it("never fails the turn when the case language lookup throws", async () => {
    (CaseRepo as any).findLanguage = async () => {
      throw new Error("db down");
    };
    expect(await resolveAnalysisLanguage({ caseId: "c1", tenantCode: "KR" })).to.equal(undefined);
  });
});

describe("sendMessageSchema uiLanguage", () => {
  const base = { message: "hello", sessionId: "s1" };

  it("accepts the supported UI languages and its absence", () => {
    for (const uiLanguage of ["en", "ko", "tl"]) expect(sendMessageSchema.validate({ ...base, uiLanguage }).error).to.equal(undefined);
    expect(sendMessageSchema.validate(base).error).to.equal(undefined);
  });

  it("rejects anything else", () => {
    expect(sendMessageSchema.validate({ ...base, uiLanguage: "fr" }).error).to.not.equal(undefined);
  });
});
