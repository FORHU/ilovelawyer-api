/** The words people read about a client request (src/constants/request-wording/, one file per market,
 * all DRAFT): none of them says what stopped being true when quotes were removed (a quote to send, a fee
 * through ilovelawyer, "goes to other lawyers", 48 hours), and each market reads in its own language.
 * The forbidden lists are the ones Wren (UK/PH) and Hana (KR) wrote in their 2026-11-29 notes. The
 * removal notices are the one place that has to say "quote": they are checked for money words instead. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { fill, wordingFor } from "../src/constants/request-wording";
import { UK_WORDING } from "../src/constants/request-wording/uk";
import { PH_WORDING } from "../src/constants/request-wording/ph";
import { KR_WORDING } from "../src/constants/request-wording/kr";
import { renderTemplate } from "../src/utils/template";

const ENGLISH_FORBIDDEN = /quote|quotation|estimate|platform fee|introduction fee|intro fee|£50|through ilovelawyer|via ilovelawyer|\bpay (them )?(here|on ilovelawyer)|up to (3|three)|three (other )?lawyers|other matching lawyers|goes? (back )?to other lawyers|went back to other lawyers|goes? wider|48 ?(h|hr|hours)|wallet|payout|earnings|escrow|client money|referral fee|once paid/i;
const KOREAN_FORBIDDEN = /견적|수수료|소개료|중개료|알선료|결제|지불|청구|다른 변호사에게 전달|다른 변호사에게 돌아/;
const MONEY = /£|₩|\bfee\b|수수료|결제|지불/i;

/** Every string in `value`, flattened, except the removal notices. */
function strings(value: unknown, skip = "removalNotice", key = ""): string[] {
  if (typeof value === "string") return [value];
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) => (k === "version" || (k === skip && key === "") ? [] : strings(v, skip, k)));
}

describe("request wording (all markets)", () => {
  it("picks one file per site: KR's Korean, PH's, else the UK's", () => {
    expect(wordingFor("KR")).to.equal(KR_WORDING);
    expect(wordingFor("PH")).to.equal(PH_WORDING);
    expect(wordingFor("UK")).to.equal(UK_WORDING);
    expect(wordingFor(undefined)).to.equal(UK_WORDING);
    expect(wordingFor("ZZ")).to.equal(UK_WORDING);
  });

  it("fills {names} and leaves an unknown one showing", () => {
    expect(fill("Hello {name}, see {link} {nope}", { name: "A", link: "B" })).to.equal("Hello A, see B {nope}");
  });

  for (const [site, wording, forbidden] of [
    ["UK", UK_WORDING, ENGLISH_FORBIDDEN],
    ["PH", PH_WORDING, ENGLISH_FORBIDDEN],
    ["KR", KR_WORDING, KOREAN_FORBIDDEN],
  ] as const) {
    it(`${site}: nothing in the request, reminder, lapse, expiry and approval texts is out of date`, () => {
      const all = strings(wording);
      expect(all.length).to.be.greaterThan(10);
      for (const text of all) expect(text, text).to.not.match(forbidden);
    });

    it(`${site}: the removal notices say no money is owed or charged, and name no amount or fee`, () => {
      const all = strings(wording.removalNotice, "");
      for (const text of all) expect(text, text).to.not.match(MONEY);
      expect(all.some((t) => /\{ref\}/.test(t))).to.equal(true);
      expect(wording.removalNotice.lawyer.direct).to.include("{until}");
    });
  }

  it("KR texts are Korean; UK and PH texts are English", () => {
    for (const text of strings(KR_WORDING)) if (text) expect(text).to.match(/[가-힣]/);
    for (const text of [...strings(UK_WORDING), ...strings(PH_WORDING)]) expect(text).to.not.match(/[가-힣]/);
  });

  it("the approval text names what the lawyer can now read, and that fees are theirs to agree (UK, PH)", () => {
    for (const w of [UK_WORDING, PH_WORDING]) {
      expect(w.approved.message).to.include("{lawyer}").and.to.match(/case/).and.to.match(/ilovelawyer (does not take|takes no) part|takes no part/);
    }
    expect(KR_WORDING.approved.message).to.include("AI와의 대화 내용");
  });

  it("the new-request and reminder emails render with the wording and carry no out-of-date text", async () => {
    for (const w of [UK_WORDING, PH_WORDING]) {
      const named = await renderTemplate("client-request-new", {
        askedForYou: true,
        practiceArea: "Employment",
        ukJurisdiction: "England and Wales",
        urgency: "Soon",
        routingExpiresAt: "Friday 23 October 2026 at 10:00",
        namedParagraph: fill(w.announceNamedParagraph, { closes: "Friday 23 October 2026 at 10:00" }),
        inboxLink: "https://uk.ilovelawyer.com/homepage/client-requests",
      });
      expect(named).to.include("Friday 23 October 2026 at 10:00");
      expect(named.replace(/<[^>]+>/g, " ")).to.not.match(ENGLISH_FORBIDDEN);
      const reminder = await renderTemplate("client-request-claim-expiring", { claimExpiresAt: "Thursday 22 October 2026 at 11:00", reminderParagraph: w.reminder.paragraph, inboxLink: "https://uk.ilovelawyer.com/x" });
      expect(reminder).to.match(/approve/i);
      expect(reminder.replace(/<[^>]+>/g, " ")).to.not.match(ENGLISH_FORBIDDEN);
    }
  });

  it("the ops digest gives each request its own time allowed: 24 hours to one lawyer, 48 for an old one sent to several", async () => {
    const html = await renderTemplate("client-request-expired-ops", {
      count: "2",
      requests: [
        { id: "direct-1", practiceArea: "A", ukJurisdiction: "B", routedAt: "C", window: "24 hours", matchingLawyers: 0 },
        { id: "old-1", practiceArea: "A", ukJurisdiction: "B", routedAt: "C", window: "48 hours", matchingLawyers: 0 },
      ],
    });
    expect(html).to.include("time allowed 24 hours").and.to.include("time allowed 48 hours");
    expect(html).to.not.match(/within 24 hours of routing/);
  });
});
