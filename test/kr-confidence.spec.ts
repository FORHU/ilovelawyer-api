/**
 * Confidence view for the KR tenant: legal_kr payloads accepted (intake_kr still dropped), the
 * per-tenant gate, and KR citations by name linked to the KR Library with chat-wonder's `kr:`
 * keys remapped. No DB, no MCP: the resolver is a fake.
 */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";

import { parseConfidencePayload, type ConfidencePayload } from "../src/utils/response-parser";
import {
  confidenceViewEnabled,
  confidenceViewEnabledForPersona,
  remapConfidenceCitations,
} from "../src/utils/message-confidence";
import {
  findKrCitations,
  rewriteKrCitationLinks,
  stripLinkedCitationsFromQuotes,
  type KrCitationResolver,
} from "../src/utils/kr-citation-links";
import { rewriteLegalCitationLinks } from "../src/utils/legal-citation-link-rewrite";

const ANSWER =
  "「근로기준법」 제23조제1항은 정당한 이유 없는 해고를 금지합니다. " +
  "대법원 2023두54914, 2026. 1. 29. 선고 판결도 같은 취지입니다. " +
  "민법 제750조는 이 사안과 관계가 없습니다.";

const LAW_ID = "11111111-1111-1111-1111-111111111111";
const CASE_ID = "22222222-2222-2222-2222-222222222222";
const LAW_HREF = `/homepage/library/laws/${LAW_ID}?category=kr-legislation&section=${encodeURIComponent("제23조")}`;
const CASE_HREF = `/homepage/library/laws/${CASE_ID}?category=kr-case-law`;

/** Resolves 근로기준법 and 2023두54914 only, like the KR Library would for exact matches. */
const fakeResolver: KrCitationResolver = async (c) => {
  if (c.kind === "law" && c.name === "근로기준법") return { routeId: LAW_ID, category: "REPUBLIC_ACT", section: c.article };
  if (c.kind === "case" && c.name === "2023두54914") return { routeId: CASE_ID, category: "JURISPRUDENCE" };
  return null;
};

const krPayload = (): ConfidencePayload => ({
  v: 1,
  persona: "legal_kr",
  model: "gpt-5.6-luna",
  coverage: "partial",
  spans: [
    { quote: "「근로기준법」 제23조제1항", tier: "QUOTED", source: "citation", why: "근로기준법 제23조", ref: "kr:law:근로기준법:제23조", why_code: "citation" },
    { quote: "대법원 2023두54914", tier: "QUOTED", source: "citation", why: "판결", ref: "kr:case:2023두54914", why_code: "citation" },
    { quote: "「근로기준법」 제23조제1항은 정당한 이유 없는 해고를 금지합니다.", tier: "SOURCED", source: "provenance", why: "근로기준법 제23조", ref: null, why_code: "sourced" },
    { quote: "민법 제750조는 이 사안과 관계가 없습니다.", tier: "UNSOURCED", source: "provenance", why: "x", ref: null, why_code: "unsourced" },
  ],
});

describe("parseConfidencePayload for KR", () => {
  it("keeps a legal_kr payload and its why_code", () => {
    const parsed = parseConfidencePayload({ type: "confidence", ...krPayload() });
    expect(parsed?.persona).to.equal("legal_kr");
    expect(parsed?.spans.map((s) => s.why_code)).to.deep.equal(["citation", "citation", "sourced", "unsourced"]);
  });

  it("still drops intake_kr", () => {
    expect(parseConfidencePayload({ ...krPayload(), persona: "intake_kr" })).to.equal(undefined);
  });

  it("ignores an unknown why_code rather than storing it", () => {
    const parsed = parseConfidencePayload({ ...krPayload(), spans: [{ quote: "문장.", tier: "SOURCED", why_code: "<b>" }] });
    expect(parsed?.spans[0]).to.not.have.property("why_code");
  });
});

describe("per-tenant Confidence view gate", () => {
  afterEach(() => {
    delete process.env.CONFIDENCE_VIEW_ENABLED;
    delete process.env.CONFIDENCE_VIEW_TENANTS;
  });

  it("is off for every tenant without CONFIDENCE_VIEW_ENABLED", () => {
    process.env.CONFIDENCE_VIEW_TENANTS = "PH,UK,KR";
    for (const t of ["PH", "UK", "KR"] as const) expect(confidenceViewEnabled(t)).to.equal(false);
  });

  it("keeps today's behaviour when CONFIDENCE_VIEW_TENANTS is unset or blank", () => {
    process.env.CONFIDENCE_VIEW_ENABLED = "true";
    for (const t of ["PH", "UK", "KR"] as const) expect(confidenceViewEnabled(t)).to.equal(true);
    process.env.CONFIDENCE_VIEW_TENANTS = "  ";
    expect(confidenceViewEnabled("KR")).to.equal(true);
  });

  it("turns KR off while PH and UK stay on, and back on", () => {
    process.env.CONFIDENCE_VIEW_ENABLED = "true";
    process.env.CONFIDENCE_VIEW_TENANTS = "PH, uk";
    expect(confidenceViewEnabled("PH")).to.equal(true);
    expect(confidenceViewEnabled("UK")).to.equal(true);
    expect(confidenceViewEnabled("KR")).to.equal(false);
    process.env.CONFIDENCE_VIEW_TENANTS = "PH,UK,KR";
    expect(confidenceViewEnabled("KR")).to.equal(true);
  });

  it("gates saved payloads by their persona's tenant", () => {
    process.env.CONFIDENCE_VIEW_ENABLED = "true";
    process.env.CONFIDENCE_VIEW_TENANTS = "PH,UK";
    expect(confidenceViewEnabledForPersona("legal")).to.equal(true);
    expect(confidenceViewEnabledForPersona("legal_uk")).to.equal(true);
    expect(confidenceViewEnabledForPersona("legal_kr")).to.equal(false);
    expect(confidenceViewEnabledForPersona("intake_kr")).to.equal(false);
  });
});

describe("findKrCitations", () => {
  it("uses the same kr: keys as chat-wonder", () => {
    expect(findKrCitations(ANSWER).map((c) => c.key)).to.deep.equal([
      "kr:law:근로기준법:제23조",
      "kr:case:2023두54914",
      "kr:law:민법:제750조",
    ]);
    expect(findKrCitations("「개인정보 보호법」 제15조의2 제1항").map((c) => c.key)).to.deep.equal(["kr:law:개인정보보호법:제15조의2"]);
  });

  it("does not read dates or counts as case numbers", () => {
    expect(findKrCitations("2023년3월부터 3개월 동안 10일마다")).to.deep.equal([]);
  });
});

describe("rewriteKrCitationLinks", () => {
  it("links resolved citations to kr-legislation and kr-case-law, and leaves the rest plain", async () => {
    const r = await rewriteKrCitationLinks(ANSWER, fakeResolver);
    expect(r.content).to.include(`[「근로기준법」 제23조제1항](${LAW_HREF})은`);
    expect(r.content).to.include(`[대법원 2023두54914](${CASE_HREF}), 2026. 1. 29.`);
    expect(r.content).to.include("민법 제750조는");
    expect(r.content).to.not.include("[민법");
    expect(r.rewrittenCount).to.equal(2);
    expect(r.strippedCount).to.equal(1);
    expect(r.hrefMap?.get("kr:law:근로기준법:제23조")).to.equal(LAW_HREF);
    expect(r.hrefMap?.get("kr:law:민법:제750조")).to.equal(null);
    expect(r.linkedLabels).to.have.members(["「근로기준법」 제23조제1항", "대법원 2023두54914"]);
  });

  it("resolves each citation once, however often it is cited", async () => {
    let calls = 0;
    const counting: KrCitationResolver = async (c) => {
      calls += 1;
      return fakeResolver(c);
    };
    const r = await rewriteKrCitationLinks(`${ANSWER} 다시 「근로기준법」 제23조를 봅니다.`, counting);
    expect(calls).to.equal(3);
    expect(r.content.match(/kr-legislation/g)).to.have.length(2);
  });

  it("never links inside an existing link or code", async () => {
    const content = "[「근로기준법」 제23조](/homepage/library/laws/x?category=kr-legislation) 와 `「근로기준법」 제23조`";
    const r = await rewriteKrCitationLinks(content, fakeResolver);
    expect(r.content).to.equal(content);
  });

  it("keeps the citation plain when resolution fails or runs out of time", async () => {
    const throws: KrCitationResolver = async () => {
      throw new Error("MCP down");
    };
    const slow: KrCitationResolver = () => new Promise((resolve) => setTimeout(() => resolve(null), 200));
    for (const resolver of [throws, slow]) {
      const r = await rewriteKrCitationLinks(ANSWER, resolver, 20);
      expect(r.content).to.equal(ANSWER);
      expect(r.rewrittenCount).to.equal(0);
    }
  });
});

describe("KR citation spans after linking", () => {
  it("remaps kr: keys to the Library hrefs and drops unresolved citation spans", async () => {
    const r = await rewriteKrCitationLinks(ANSWER, fakeResolver);
    const spans = remapConfidenceCitations(krPayload(), r.hrefMap).spans.filter((s) => s.source === "citation");
    expect(spans.map((s) => s.ref)).to.deep.equal([LAW_HREF, CASE_HREF]);
  });

  it("drops a citation span whose citation did not resolve", async () => {
    const payload = krPayload();
    payload.spans.push({ quote: "민법 제750조", tier: "QUOTED", source: "citation", why: "", ref: "kr:law:민법:제750조" });
    const r = await rewriteKrCitationLinks(ANSWER, fakeResolver);
    expect(remapConfidenceCitations(payload, r.hrefMap).spans.some((s) => s.ref === "kr:law:민법:제750조")).to.equal(false);
  });

  it("takes linked citation text out of sentence quotes, so the prose around the link matches", async () => {
    const r = await rewriteKrCitationLinks(ANSWER, fakeResolver);
    const spans = stripLinkedCitationsFromQuotes(krPayload(), r.linkedLabels!).spans;
    expect(spans[2].quote).to.equal("은 정당한 이유 없는 해고를 금지합니다.");
    // An unlinked citation stays in its sentence, which still matches as plain prose.
    expect(spans[3].quote).to.equal("민법 제750조는 이 사안과 관계가 없습니다.");
    // Citation spans keep their own quote.
    expect(spans[0].quote).to.equal("「근로기준법」 제23조제1항");
  });
});

describe("rewriteLegalCitationLinks for KR", () => {
  afterEach(() => delete process.env.KR_CITATION_LINKS_ENABLED);

  it("leaves a KR answer untouched with KR_CITATION_LINKS_ENABLED off", async () => {
    const r = await rewriteLegalCitationLinks(ANSWER, "KR");
    expect(r.content).to.equal(ANSWER);
    expect(r.hrefMap).to.equal(undefined);
  });
});
