import ClientCaseCtrl from "../src/controllers/client-case.controller";
import ClientEvidenceDraftSvc from "../src/services/client-evidence-draft.service";
import { expect } from "chai";
import { describe, it } from "mocha";
import Requests from "../src/services/client-request.service";
import {
  MAX_EVIDENCE_DATES,
  dateSuggestionFields,
  detectEvidenceDates,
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
          } as Parameters<typeof Requests.create>[2],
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
    expect(detectEvidenceDates("2026년 11월 20일 임금 지급")).to.deep.equal([{ date: "2026-11-20", purpose: "임금 지급" }]);
    expect(detectEvidenceDates("Payment received 20 November 2026")).to.deep.equal([{ date: "2026-11-20", purpose: "Payment received" }]);
    expect(detectEvidenceDates("2026-11-20: Rent paid")).to.deep.equal([{ date: "2026-11-20", purpose: "Rent paid" }]);
  });
  it("offers every clear date in a log, once each and in its order (#930)", () => {
    const log = "Damp log\r\n3 October 2026 - Reported mould\r\n2026-10-10 Landlord visited\r\n2026-10-10 Took photos\r\nNovember 2, 2026: Saw the GP, letter came 5 November 2026\r\n";
    expect(detectEvidenceDates(log)).to.deep.equal([
      { date: "2026-10-03", purpose: "Reported mould" },
      { date: "2026-10-10", purpose: "Landlord visited" },
      { date: "2026-11-02", purpose: "Saw the GP, letter came 5 November 2026" },
      { date: "2026-11-05", purpose: "November 2, 2026: Saw the GP, letter came" },
    ]);
  });
  it("reads a page that came as one long line quickly, keeping only the words around each date", () => {
    const page = `${"word ".repeat(60)}2026-10-03 Reported mould${" ".repeat(400_000)}${"2026-10-10 Visited ".repeat(20_000)}`;
    const started = Date.now();
    const found = detectEvidenceDates(page);
    expect(Date.now() - started).to.be.lessThan(1500);
    expect(found.map((d) => d.date)).to.deep.equal(["2026-10-03", "2026-10-10"]);
    expect(found[0].purpose).to.match(/^word .*word Reported mould$/);
  });
  it("offers at most ten", () => {
    const log = Array.from({ length: 14 }, (_, i) => `2026-10-${String(i + 1).padStart(2, "0")} Rent paid`).join("\n");
    const found = detectEvidenceDates(log);
    expect(found).to.have.length(MAX_EVIDENCE_DATES);
    expect(found[9].date).to.equal("2026-10-10");
  });
  it("leaves out ambiguous, impossible and unexplained dates without losing the clear ones", () => {
    for (const text of ["06/12/2026 rent", "2026-02-30 rent", "2026-02-22", "Just a note"])
      expect(detectEvidenceDates(text), text).to.deep.equal([]);
    expect(detectEvidenceDates("06/12/2026 rent\n2026-02-30 rent\n2026-02-22\n2026-12-05 receipt")).to.deep.equal([{ date: "2026-12-05", purpose: "receipt" }]);
    expect(realDay("2024-02-29")).to.equal(true);
    expect(realDay("2026-02-29")).to.equal(false);
  });
  it("reads a file saved with one date before, and gives an older app its one date only when it's the only one", () => {
    const [a, b] = [{ date: "2026-10-03", purpose: "Reported" }, { date: "2026-10-10", purpose: "Visited" }];
    expect(dateSuggestionFields(null)).to.deep.equal({ dateSuggestion: null, dateSuggestions: [] });
    expect(dateSuggestionFields(JSON.stringify(a))).to.deep.equal({ dateSuggestion: a, dateSuggestions: [a] });
    expect(dateSuggestionFields(JSON.stringify({ ...a, all: [a, b] }))).to.deep.equal({ dateSuggestion: null, dateSuggestions: [a, b] });
  });
});

describe("confirming a waiting file with its dates", () => {
  const confirm = ClientEvidenceDraftSvc.confirm;
  let sent: unknown[];
  beforeEach(() => {
    sent = [];
    ClientEvidenceDraftSvc.confirm = (async (...args: unknown[]) => { sent.push(args[4]); return { id: "doc-1" }; }) as typeof confirm;
  });
  afterEach(() => { ClientEvidenceDraftSvc.confirm = confirm; });
  const post = (body: unknown) => ClientCaseCtrl.confirmEvidenceDraft(
    { body, params: { caseId: "c", draftId: "d" }, user: { userId: "u" }, workspace: { organizationId: "o", role: "OWNER", tenantCode: "UK" } } as any,
    { json: () => undefined } as any,
  );
  const event = (date: string, purpose = "Rent paid") => ({ date, purpose });

  it("takes every ticked date, an older app's one, or none", async () => {
    await post({ events: [event("2026-10-03", " Reported "), event("2026-10-10")] });
    await post({ eventDate: "2026-10-03", eventPurpose: "Reported" });
    await post(undefined);
    await post({ events: [] });
    expect(sent).to.deep.equal([[event("2026-10-03", "Reported"), event("2026-10-10")], [event("2026-10-03", "Reported")], [], []]);
  });
  it("refuses the lot when one isn't a real date with a description, or there are too many", async () => {
    for (const events of [[event("2026-10-03"), event("2026-02-30")], [event("2026-10-03", " ")], [event("2026-10-03", "x".repeat(501))], [null], "2026-10-03", Array(11).fill(event("2026-10-03"))]) {
      const failure = await post({ events }).then(() => null, (e) => e);
      expect(failure?.code, JSON.stringify(events).slice(0, 60)).to.equal("INVALID_EVIDENCE_DATE");
    }
    expect(sent).to.deep.equal([]);
  });
});
