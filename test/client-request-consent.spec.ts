/** What a client agrees to before asking one lawyer by name (R-3): the three-stage wording of Wren (UK),
 * Tala (PH) and Hana (KR), each with its own version, so a client who agreed to the quote wording is asked
 * again. All of it DRAFT, NOT APPROVED. Checks what the text must say and must not say, and that the old
 * acknowledgement for a quote that already exists is untouched. No database: the checks run before any. */
import { expect } from "chai";
import { describe, it } from "mocha";
import ClientRequestSvc from "../src/services/client-request.service";
import {
  CLIENT_REQUEST_DIRECT_CONSENT_VERSION,
  CLIENT_REQUEST_REFERRAL_DISCLOSURE,
  KR_CLIENT_REQUEST_DIRECT_CONSENT_VERSION,
  requestWordingFor,
} from "../src/constants/client-request.constants";

// Wren's forbidden list (2026-11-29 UK note, section 4) and Hana's (KR note, section 3).
const ENGLISH_FORBIDDEN = /quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|\bpay (them )?(here|on ilovelawyer)|up to (3|three)|three (other )?lawyers|other matching lawyers|goes? (back )?to other lawyers|goes? wider|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|client money|referral fee|once paid/i;
const KOREAN_FORBIDDEN = /견적|수수료|소개료|중개료|알선료|결제|지불|청구|다른 변호사에게 전달|다른 변호사에게 돌아/;

/** Versions the clients may still hold from before: each must now be refused as stale. */
const OLD_VERSIONS = { UK: ["2026-11-24-draft", "2026-11-24-direct-draft-4"], KR: ["kr-2026-11-24-direct-pay-draft", "kr-2026-11-24-direct-pay-direct-draft"] };

const ask = (tenantCode: string, consentVersion: string, withLawyer = true) =>
  ClientRequestSvc.create({ id: "org-1", role: "OWNER", tenantCode } as any, "client-1", { caseId: "case-1", consentAccepted: true, consentVersion, lawyerId: withLawyer ? "lawyer-1" : undefined } as any).then(
    () => ({ status: 201, code: "" }),
    (e: any) => ({ status: e.statusCode, code: e.code, version: e.details?.version as string | undefined }),
  );

describe("the consent for asking one lawyer (R-3 draft, not approved)", () => {
  describe("UK (Wren)", () => {
    const { version, consentText: text } = requestWordingFor("UK").directConsent;

    it("says the three stages: a summary to the chosen solicitor only, then the names (the client's own too) for a conflict check, then the whole case once they approve", () => {
      expect(text).to.include("a short summary of your case with the solicitor you chose, and only them");
      expect(text).to.include("your name and the names of the people and organisations in your case").and.to.include("check for a conflict of interest");
      expect(text).to.include("They have 24 hours to reply");
      expect(text).to.include("approve your case, they can read your full case, its documents and your chat with the AI");
    });

    it("says what happens if they don't approve: the names go, the request closes, it is not passed on, the client may ask another", () => {
      expect(text).to.include("they lose sight of the names, your request closes and it isn't passed to anyone else. You can ask another solicitor");
    });

    it("says ilovelawyer takes no part in any fee and the client pays the solicitor directly, with nothing about quotes or paying through ilovelawyer", () => {
      expect(text).to.include("doesn't set, collect or take any part of the solicitor's fee").and.to.include("pay them directly");
      expect(text).to.not.match(ENGLISH_FORBIDDEN);
    });

    it("is marked as a new version, and a client on either old version is asked to agree again", async () => {
      expect(version).to.equal("2026-11-29-direct-approve-draft-1").and.to.equal(CLIENT_REQUEST_DIRECT_CONSENT_VERSION);
      for (const old of OLD_VERSIONS.UK) expect(await ask("UK", old)).to.deep.equal({ status: 409, code: "CONSENT_VERSION_STALE", version });
    });
  });

  describe("KR (Hana)", () => {
    const { version, consentText: text } = requestWordingFor("KR").directConsent;

    it("is Korean and says the three stages, the one lawyer, what happens without approval, the lawyer's copy and the right to refuse", () => {
      expect(text).to.match(/[가-힣]/);
      expect(text).to.include("1단계").and.to.include("2단계").and.to.include("3단계");
      expect(text).to.include("선택한 변호사 1명");
      expect(text).to.include("이해충돌 확인을 위해서만");
      expect(text).to.include("변호사가 이미 확인한 내용은 기억하고 있을 수 있으며");
      expect(text).to.include("다른 변호사에게 자동으로 전달되지 않으며");
      expect(text).to.include("거부할 권리");
    });

    it("has no 견적, no fee words, and says ilovelawyer is not a party to the engagement", () => {
      expect(text).to.not.match(KOREAN_FORBIDDEN);
      expect(text).to.include("변호사 선임 계약의 당사자가 아닙니다");
    });

    it("is a new version, and a KR client on an old version, or on the UK's, is asked to agree again", async () => {
      expect(version).to.equal("kr-2026-11-29-approve-draft-1").and.to.equal(KR_CLIENT_REQUEST_DIRECT_CONSENT_VERSION);
      for (const old of [...OLD_VERSIONS.KR, requestWordingFor("UK").directConsent.version]) expect(await ask("KR", old)).to.deep.equal({ status: 409, code: "CONSENT_VERSION_STALE", version });
    });
  });

  describe("PH (Tala)", () => {
    const wording = requestWordingFor("PH");
    const uk = requestWordingFor("UK");

    it("has its own text and version, not the UK's: lawyers, not solicitors; no pounds", () => {
      expect(wording.directConsent.version).to.equal("ph-2026-11-29-direct-draft-1").and.to.not.equal(uk.directConsent.version);
      expect(wording.directConsent.consentText).to.not.match(/solicitor|£|\bUK\b/i);
      expect(wording.directConsent.consentText).to.include("Data Privacy Act of 2012").and.to.include("does not collect the lawyer's fee or take any part of it");
      expect(wording.directConsent.consentText).to.not.match(ENGLISH_FORBIDDEN);
    });

    it("keeps its open blanks showing, so nobody ships it by mistake: the privacy link and the DPO's email", () => {
      expect(wording.directConsent.consentText).to.include("[link]").and.to.include("[DPO email - to fill]");
    });

    it("shows PH lines, not the UK's, with a quote that already exists", () => {
      expect(wording.referralDisclosure).to.not.equal(uk.referralDisclosure);
      expect(wording.sharingNotice).to.not.match(/solicitor/i);
    });
  });

  it("with nobody named a request is refused before the consent is read, in every market", async () => {
    for (const site of ["UK", "KR", "PH"]) expect(await ask(site, "anything", false)).to.deep.include({ status: 400, code: "LAWYER_REQUIRED" });
  });

  it("keeps the old acknowledgement text for a quote that already exists (the paid tail), until R-10a", () => {
    expect(CLIENT_REQUEST_REFERRAL_DISCLOSURE).to.include("You pay the lawyer's quoted fee, nothing more, through ilovelawyer");
    expect(requestWordingFor("UK").referralDisclosure).to.equal(CLIENT_REQUEST_REFERRAL_DISCLOSURE);
  });
});
