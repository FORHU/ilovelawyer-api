import { expect } from "chai";
import { describe, it } from "mocha";
import Requests from "../src/services/client-request.service";
import {
  detectEvidenceDate,
  realDay,
} from "../src/services/evidence-date.service";
import { isKrConsultationVersion } from "../src/markets/kr/consultation";
import HttpError from "../src/utils/http-error";

describe("selective consultation consent", () => {
  for (const tenantCode of ["KR", "UK"] as const) {
    const legacy = Requests.consent(true, tenantCode);
    const selective = Requests.consent(true, tenantCode, true);
    it(`binds the ${tenantCode} wording to a distinct version`, () => {
      expect(selective.version).not.to.equal(legacy.version);
      if (tenantCode === "KR") {
        expect(isKrConsultationVersion(legacy.version)).to.equal(true);
        expect(isKrConsultationVersion(selective.version)).to.equal(true);
        expect(
          "sharingVersion" in selective && selective.sharingVersion,
        ).not.to.equal("sharingVersion" in legacy && legacy.sharingVersion);
      }
    });
    it(`rejects stale ${tenantCode} consent and incomplete selection before querying cases`, async () => {
      for (const [change, reason] of [
        [
          {
            sharedDocumentIds: [],
            summaryVersion: "seen",
            consentVersion: legacy.version,
          },
          "CONSENT_VERSION_STALE",
        ],
        [
          { sharedDocumentIds: [], consentVersion: selective.version },
          "SHARING_SELECTION_REQUIRED",
        ],
        [
          {
            shareConversation: false,
            summaryVersion: "seen",
            consentVersion: selective.version,
          },
          "SHARING_SELECTION_REQUIRED",
        ],
        [{ consentVersion: selective.version }, "CONSENT_VERSION_STALE"],
      ] as const) {
        const failure = await Requests.create(
          { id: "fixture", role: "OWNER", tenantCode },
          "client",
          {
            caseId: "test",
            lawyerId: "recipient",
            consentAccepted: true,
            ...change,
            ...("sharedDocumentIds" in change ? { sharedDocumentIds: [] } : {}),
          },
        ).then(
          () => null,
          (error) => error as HttpError,
        );
        expect(failure?.code).to.equal(reason);
      }
    });
  }
});

describe("reviewable evidence dates", () => {
  it("preserves the source event in English and Korean", () => {
    expect(detectEvidenceDate("2026년 11월 20일 임금 지급")).to.deep.equal({
      date: "2026-11-20",
      purpose: "임금 지급",
    });
    expect(
      detectEvidenceDate("Payment received 20 November 2026"),
    ).to.deep.equal({ date: "2026-11-20", purpose: "Payment received" });
    expect(detectEvidenceDate("2026-11-20: Rent paid")).to.deep.equal({
      date: "2026-11-20",
      purpose: "Rent paid",
    });
  });
  it("leaves ambiguous, competing, impossible and unexplained dates for manual entry", () => {
    for (const text of [
      "06/12/2026 rent",
      "2026-02-30 rent",
      "2026-02-22",
      "2026-12-04 rent\n2026-12-05 receipt",
      "Just a note",
    ])
      expect(detectEvidenceDate(text)).to.equal(null);
    expect(realDay("2024-02-29")).to.equal(true);
    expect(realDay("2026-02-29")).to.equal(false);
  });
});
