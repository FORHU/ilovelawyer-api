import { expect } from "chai";
import request from "supertest";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import { getLawSourceProvider } from "../src/legal/law-source/law-source.registry";

function tokenFor(userId: string) {
  return jwt.sign({ userId }, ACCESS_TOKEN_SECRET, { expiresIn: "1h" });
}

/** A single JSON-RPC tools/call response, structuredContent form. */
function mcpResponse(structuredContent: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { structuredContent } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

const UK_CASELAW_BASE = "https://caselaw.nationalarchives.gov.uk";
const SLUG = "uksc/2099/1";
const CASE_URL = `${UK_CASELAW_BASE}/${SLUG}`;

const caseLawSearchResult = {
  results: [
    {
      uri: SLUG,
      title: "UK Test Appellant v UK Test Respondent",
      court: "United Kingdom Supreme Court",
      published: "2099-01-15T00:00:00Z",
      updated: "2099-01-15T00:00:00Z",
      identifiers: [{ type: "ukncn", value: "[2099] UKSC 1", slug: SLUG }],
      xml_url: `${CASE_URL}/data.xml`,
      pdf_url: `${CASE_URL}/data.pdf`,
    },
  ],
  page: 1,
  has_more: false,
};

describe("UK Library source (LawSourceProvider)", () => {
  const ukUser = crypto.randomUUID();
  const ukOrgId = crypto.randomUUID();
  const realFetch = globalThis.fetch;

  function stubFetch(handler: (init?: RequestInit) => Promise<Response> | Response) {
    globalThis.fetch = (async (_input: unknown, init?: RequestInit) => handler(init)) as typeof fetch;
  }

  /** Reads the `court` MCP tool argument off a stubbed fetch call's JSON-RPC body — lets a
   * multi-court test respond differently per court, the same way the real upstream would. */
  function courtArgFrom(init?: RequestInit): string | undefined {
    const body = JSON.parse(String(init?.body)) as { params?: { arguments?: { court?: string } } };
    return body.params?.arguments?.court;
  }

  /** Same, for the `page` argument — lets a paging test answer each page differently. */
  function pageArgFrom(init?: RequestInit): number | undefined {
    const body = JSON.parse(String(init?.body)) as { params?: { arguments?: { page?: number } } };
    return body.params?.arguments?.page;
  }

  /** Builds one `case_law_search` hit for the merge/pagination tests below — distinct from the
   * shared `caseLawSearchResult` fixture used by the single-court tests. */
  function caseHit(opts: { slug: string; ncn: string; published: string }) {
    const url = `https://caselaw.nationalarchives.gov.uk/${opts.slug}`;
    return {
      uri: opts.slug,
      title: `Merge Test ${opts.ncn}`,
      court: "Test Court",
      published: opts.published,
      updated: opts.published,
      identifiers: [{ type: "ukncn", value: opts.ncn, slug: opts.slug }],
      xml_url: `${url}/data.xml`,
      pdf_url: `${url}/data.pdf`,
    };
  }

  before(async () => {
    const ukTenant = await prisma.tenant.upsert({
      where: { code: "UK" },
      update: {},
      create: { code: "UK", name: "United Kingdom" },
    });
    await prisma.user.create({
      data: { role: "LAWYER", id: ukUser, email: `uk-src-${ukUser}@example.com`, username: `uk-src-${ukUser}` },
    });
    await prisma.organization.create({
      data: {
        id: ukOrgId,
        name: "UK Law Source Org",
        slug: `uk-src-${ukOrgId}`,
        tenantId: ukTenant.id,
        createdById: ukUser,
        members: { create: { userId: ukUser, role: "OWNER" } },
      },
    });
  });

  // Browse pages are cached in the database by court and page size. Each test stubs its own UK
  // source, so a page cached by an earlier test (same court, same size) must not answer for it.
  beforeEach(async () => {
    await prisma.lawBrowsePage.deleteMany({ where: { filterKey: { contains: "t=UK" } } });
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    const row = await prisma.law.findUnique({ where: { jurisSourceId: CASE_URL } });
    if (row) await prisma.citationEdge.deleteMany({ where: { fromLawId: row.id } });
    await prisma.law.deleteMany({ where: { jurisSourceId: CASE_URL } });
    await prisma.lawBrowsePage.deleteMany({ where: { filterKey: { contains: "t=UK" } } });
    await prisma.organizationMember.deleteMany({ where: { userId: ukUser } });
    await prisma.organization.deleteMany({ where: { id: ukOrgId } });
    await prisma.user.deleteMany({ where: { id: ukUser } });
  });

  it("dispatches to the UK provider by tenantCode and 501s an unmapped one", () => {
    expect(getLawSourceProvider("UK").tenantCode).to.equal("UK");
    expect(() => getLawSourceProvider("XX" as never)).to.throw(/coming soon/i);
  });

  it("search: MCP miss -> writes a UK-tenant Law row through and returns source uk-legal-mcp", async () => {
    stubFetch(() => mcpResponse(caseLawSearchResult));

    const res = await request(app)
      .get("/api/law/search?category=uk-case-law&q=uk-test-nonce")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(200);
    expect(res.body.meta.source).to.equal("uk-legal-mcp");
    expect(res.body.items[0].case_number).to.equal("[2099] UKSC 1");
    expect(res.body.items[0].id).to.equal(res.body.items[0].stored_id);

    const row = await prisma.law.findUnique({ where: { jurisSourceId: CASE_URL } });
    expect(row).to.not.be.null;
    expect(row!.category).to.equal("JURISPRUDENCE");
    expect(row!.division).to.equal("UKSC");
    const ukTenant = await prisma.tenant.findUnique({ where: { code: "UK" } });
    expect(row!.tenantId).to.equal(ukTenant!.id);
  });

  it("search: MCP unreachable -> page 1 falls back to stored rows matching the text", async () => {
    stubFetch(() => {
      throw new Error("MCP must not be reached on a local hit");
    });

    const res = await request(app)
      .get("/api/law/search?category=uk-case-law&q=UK Test Appellant")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(200);
    expect(res.body.meta.source).to.equal("cache");
    expect(res.body.items.map((i: { id: string }) => i.id)).to.include(
      (await prisma.law.findUnique({ where: { jurisSourceId: CASE_URL } }))!.id,
    );
  });

  it("search: a court filter scopes the local cache and searches upstream per selected court", async () => {
    // The stored UKSC row above matches the text but not the court, so this must go upstream.
    const ewca = caseHit({ slug: "ewca/civ/2099/40", ncn: "[2099] EWCA Civ 40", published: "2099-02-01T00:00:00Z" });
    // A stray other-court hit, as if upstream ignored the court argument — must be dropped.
    const stray = caseHit({ slug: "ewhc/admin/2099/41", ncn: "[2099] EWHC 41 (Admin)", published: "2099-02-01T00:00:00Z" });
    const courtsAsked: (string | undefined)[] = [];
    stubFetch((init) => {
      courtsAsked.push(courtArgFrom(init));
      return mcpResponse({ results: [ewca, stray], page: 1, has_more: false });
    });

    try {
      const res = await request(app)
        .get("/api/law/search?category=uk-case-law&q=UK Test Appellant&court=ewca/civ")
        .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
        .set("X-Organization-Id", ukOrgId);

      expect(res.status).to.equal(200);
      expect(res.body.meta.source).to.equal("uk-legal-mcp");
      expect(courtsAsked).to.deep.equal(["ewca/civ"]);
      expect(res.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal(["[2099] EWCA Civ 40"]);

      // And a court the stored row does belong to is still served from the local cache.
      stubFetch(() => {
        throw new Error("MCP must not be reached on a court-matching local hit");
      });
      const cached = await request(app)
        .get("/api/law/search?category=uk-case-law&q=UK Test Appellant&court=uksc,ukpc")
        .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
        .set("X-Organization-Id", ukOrgId);
      expect(cached.status).to.equal(200);
      expect(cached.body.meta.source).to.equal("cache");
      expect(cached.body.items.map((i: { case_number: string }) => i.case_number)).to.include("[2099] UKSC 1");
    } finally {
      await prisma.law.deleteMany({
        where: { jurisSourceId: { in: [ewca, stray].map((h) => `${UK_CASELAW_BASE}/${h.uri}`) } },
      });
    }
  });

  it("search: pages via an opaque cursor, and a fetched page is served from cache after", async () => {
    const p1 = caseHit({ slug: "uksc/2099/50", ncn: "[2099] UKSC 50", published: "2099-03-01T00:00:00Z" });
    const p2 = caseHit({ slug: "uksc/2099/51", ncn: "[2099] UKSC 51", published: "2099-03-02T00:00:00Z" });
    const pagesAsked: (number | undefined)[] = [];
    stubFetch((init) => {
      const page = pageArgFrom(init);
      pagesAsked.push(page);
      return mcpResponse(page === 2 ? { results: [p2], page: 1, has_more: false } : { results: [p1], page: 1, has_more: true });
    });
    const q = `paging-nonce-${crypto.randomUUID()}`;
    const get = (extra = "") =>
      request(app)
        .get(`/api/law/search?category=uk-case-law&q=${q}&limit=1${extra}`)
        .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
        .set("X-Organization-Id", ukOrgId);

    try {
      const first = await get();
      expect(first.status).to.equal(200);
      expect(first.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal(["[2099] UKSC 50"]);
      expect(first.body.cursor).to.be.a("string");

      const second = await get(`&cursor=${first.body.cursor}`);
      expect(second.status).to.equal(200);
      expect(second.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal(["[2099] UKSC 51"]);
      expect(second.body.cursor).to.be.null;
      expect(pagesAsked).to.deep.equal([1, 2]);

      // Paging back is served from the cached page, not re-fetched.
      stubFetch(() => {
        throw new Error("MCP must not be reached for a cached search page");
      });
      const again = await get();
      expect(again.status).to.equal(200);
      expect(again.body.meta.source).to.equal("cache");
      expect(again.body.cursor).to.equal(first.body.cursor);
    } finally {
      await prisma.law.deleteMany({
        where: { jurisSourceId: { in: [p1, p2].map((h) => `${UK_CASELAW_BASE}/${h.uri}`) } },
      });
    }
  });

  it("search: a court filter keeps TNA's opaque-id hits (no court in the uri)", async () => {
    const opaque = caseHit({ slug: "tna.zz99test", ncn: "[2099] UKSC 52", published: "2099-03-03T00:00:00Z" });
    stubFetch(() => mcpResponse({ results: [opaque], page: 1, has_more: false }));
    try {
      const res = await request(app)
        .get(`/api/law/search?category=uk-case-law&q=opaque-nonce-${crypto.randomUUID()}&court=uksc`)
        .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
        .set("X-Organization-Id", ukOrgId);
      expect(res.status).to.equal(200);
      expect(res.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal(["[2099] UKSC 52"]);
    } finally {
      await prisma.law.deleteMany({ where: { jurisSourceId: `${UK_CASELAW_BASE}/${opaque.uri}` } });
    }
  });

  it("search: rejects a malformed cursor", async () => {
    const res = await request(app)
      .get("/api/law/search?category=uk-case-law&q=anything&cursor=not-a-cursor")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(400);
  });

  it("search: rejects an unknown court", async () => {
    const res = await request(app)
      .get("/api/law/search?category=uk-case-law&q=anything&court=not-a-court")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(400);
  });

  it("document: fills lazy detail from the MCP, then serves it from cache", async () => {
    const lawId = (await prisma.law.findUnique({ where: { jurisSourceId: CASE_URL } }))!.id;
    await prisma.law.update({ where: { id: lawId }, data: { detailFetchedAt: null } });

    let calls = 0;
    stubFetch(() => {
      calls += 1;
      // judgment_get_index and citations_network fire in parallel; both stubs are harmless
      // to each other since the provider maps by shape.
      return mcpResponse({
        paragraphs: [{ eId: "para_1", preview: "1. Introduction" }],
        neutral_citations: ["[2000] UKSC 9"],
        law_report_refs: [],
        legislation_refs: ["Data Protection Act 2018"],
        si_refs: [],
        eu_refs: [],
        total_citations: 2,
      });
    });

    const first = await request(app)
      .get(`/api/law/document?category=uk-case-law&id=${lawId}`)
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(first.status).to.equal(200);
    expect(first.body.detail.fetched).to.equal(true);
    expect(first.body.source).to.equal("uk-legal-mcp");
    expect(calls).to.be.greaterThan(0);

    stubFetch(() => {
      throw new Error("MCP must not be reached once detail is stored");
    });
    const second = await request(app)
      .get(`/api/law/document?category=uk-case-law&id=${lawId}`)
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(second.status).to.equal(200);
    expect(second.body.source).to.equal("cache");
  });

  it("search: MCP unavailable + nothing stored -> 502", async () => {
    stubFetch(() => new Response("upstream boom", { status: 503 }));

    const res = await request(app)
      .get("/api/law/search?category=uk-legislation&q=totally-unstored-query-xyz")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(502);
  });

  it("browse: rejects uk-legislation with 400 (no query-less list upstream)", async () => {
    const res = await request(app)
      .get("/api/law/browse?category=uk-legislation")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(400);
  });

  it("citations/expand: UK runs citations_network inline and returns DONE with edges", async () => {
    const lawId = (await prisma.law.findUnique({ where: { jurisSourceId: CASE_URL } }))!.id;
    await prisma.citationEdge.deleteMany({ where: { fromLawId: lawId } });
    await prisma.law.update({ where: { id: lawId }, data: { citationsExtractedAt: null } });

    // One stub serves both citations_network (reads *_refs / neutral_citations) and
    // citations_resolve (reads resolved_url) — the unresolved path is enough for the contract.
    stubFetch(() =>
      mcpResponse({
        neutral_citations: ["[2000] UKSC 9"],
        law_report_refs: [],
        legislation_refs: [],
        si_refs: [],
        eu_refs: [],
        total_citations: 1,
        raw: "[2000] UKSC 9",
        type: "case",
        resolved_url: null,
        confidence: 0,
      }),
    );

    const res = await request(app)
      .post(`/api/law/${lawId}/citations/expand`)
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(200);
    expect(res.body.status).to.equal("DONE");
    expect(res.body.edges).to.be.an("array").with.length(1);
    expect(res.body.edges[0].citationType).to.equal("case");
    expect(res.body.edges[0].toRawReference).to.equal("[2000] UKSC 9");
  });

  it("pdf proxy: streams a judgment PDF from our origin without X-Frame-Options, no auth", async () => {
    // A made-up judgment, so the test never deletes a real stored row.
    const caseUrl = "https://caselaw.nationalarchives.gov.uk/ewhc/kb/2099/9999";
    await prisma.law.deleteMany({ where: { jurisSourceId: caseUrl } });
    const ukTenant = await prisma.tenant.findUnique({ where: { code: "UK" } });
    const leg = await prisma.law.create({
      data: {
        jurisSourceId: caseUrl,
        category: "JURISPRUDENCE",
        tenantId: ukTenant!.id,
        title: "Test v Proxy",
        jurisUrl: caseUrl,
        pdfUrl: "https://assets.caselaw.nationalarchives.gov.uk/ewhc/kb/2099/9999/data.pdf",
        rawJson: {},
      },
    });

    const pdfBytes = Buffer.from("%PDF-1.4\n%mock\n");
    stubFetch(
      () =>
        new Response(pdfBytes, { status: 200, headers: { "content-type": "application/pdf" } }),
    );

    const res = await request(app).get(`/api/law/${leg.id}/pdf`); // no Authorization header

    expect(res.status).to.equal(200);
    expect(res.headers["content-type"]).to.match(/application\/pdf/);
    expect(res.headers["x-frame-options"]).to.be.undefined;
    expect(res.headers["cross-origin-resource-policy"]).to.equal("cross-origin");

    stubFetch(() => new Response("<html>waf challenge</html>", { status: 202, headers: { "content-type": "text/html" } }));
    const blocked = await request(app).get(`/api/law/${leg.id}/pdf`);
    expect(blocked.status).to.equal(502);

    await prisma.law.deleteMany({ where: { id: leg.id } });
  });

  it("pdf proxy: frames legislation.gov.uk's HTML rendition, never asking for its PDF", async () => {
    // A made-up Act number, so the test never deletes a real stored row.
    const legUrl = "https://www.legislation.gov.uk/ukpga/2099/9999";
    await prisma.law.deleteMany({ where: { jurisSourceId: legUrl } });
    const ukTenant = await prisma.tenant.findUnique({ where: { code: "UK" } });
    const leg = await prisma.law.create({
      data: {
        jurisSourceId: legUrl,
        category: "REPUBLIC_ACT",
        tenantId: ukTenant!.id,
        title: "Human Rights Act 1998",
        jurisUrl: legUrl,
        rawJson: {},
      },
    });

    // What legislation.gov.uk actually answers a server today: the PDF is challenged, the HTML is not.
    const requested: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      requested.push(url);
      if (url.endsWith("/data.pdf")) {
        return new Response("", {
          status: 202,
          headers: { "content-type": "text/html; charset=UTF-8", "x-amzn-waf-action": "challenge" },
        });
      }
      return new Response(
        '<html><head><link rel="stylesheet" href="/styles/HTML5_styles/primary.css"></head><body><h1>Human Rights Act 1998</h1></body></html>',
        { status: 200, headers: { "content-type": "text/html;charset=utf-8" } },
      );
    }) as typeof fetch;

    const res = await request(app).get(`/api/law/${leg.id}/pdf?section=1`);

    // Straight to the HTML — the PDF is never asked for.
    expect(requested).to.deep.equal([`${legUrl}/section/1/data.html`]);
    expect(res.status).to.equal(200);
    expect(res.headers["content-type"]).to.match(/text\/html/);
    expect(res.headers["x-frame-options"]).to.be.undefined;
    expect(res.headers["content-security-policy"]).to.match(/^sandbox allow-popups allow-popups-to-escape-sandbox;/);
    expect(res.headers["content-security-policy"]).not.to.contain("allow-scripts");
    expect(res.text).to.contain("Human Rights Act 1998");
    expect(res.text).to.contain('href="https://www.legislation.gov.uk/styles/HTML5_styles/primary.css"');

    await prisma.law.deleteMany({ where: { id: leg.id } });
  });

  it("browse: uk-case-law paginates via an opaque cursor and caches the page", async () => {
    stubFetch(() => mcpResponse({ ...caseLawSearchResult, has_more: true }));

    const res = await request(app)
      .get("/api/law/browse?category=uk-case-law&court=uksc")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(200);
    expect(res.body.meta.dataset).to.equal("uk-case-law");
    expect(res.body.cursor).to.be.a("string");

    const page = await prisma.lawBrowsePage.findFirst({ where: { filterKey: { contains: "t=UK" } } });
    expect(page).to.not.be.null;
  });

  it("browse: an unknown court is rejected by validation with 400 (never reaches the MCP)", async () => {
    stubFetch(() => {
      throw new Error("MCP must not be called for an invalid court");
    });
    const res = await request(app)
      .get("/api/law/browse?category=uk-case-law&court=nica")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);
    expect(res.status).to.equal(400);
  });

  it("browse: an MCP tool error (isError + non-JSON text) surfaces cleanly, not as a 500", async () => {
    // Mirrors the real payload for a court TNA's atom feed rejects — `result.isError: true` and
    // `content[0].text` = "Internal error: {json}" (NOT parseable JSON).
    stubFetch(
      () =>
        new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              isError: true,
              content: [
                {
                  type: "text",
                  text: 'Internal error: {"error_category": "validation", "description": "Upstream rejected the request (400)"}',
                },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );

    const res = await request(app)
      // a court not touched by the other browse tests, so this misses the LawBrowsePage cache
      .get("/api/law/browse?category=uk-case-law&court=ewhc%2Fch")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.be.oneOf([400, 502]);
    expect(res.status).to.not.equal(500);
  });

  it("browse: multiple selected courts merge into one newest-first list", async () => {
    const older = caseHit({ slug: "uksc/2099/20", ncn: "[2099] UKSC 20", published: "2099-01-01T00:00:00Z" });
    const newer = caseHit({ slug: "ukpc/2099/21", ncn: "[2099] UKPC 21", published: "2099-06-01T00:00:00Z" });

    stubFetch((init) => {
      const court = courtArgFrom(init);
      const item = court === "uksc" ? older : newer;
      return mcpResponse({ results: [item], page: 1, has_more: false });
    });

    const res = await request(app)
      .get("/api/law/browse?category=uk-case-law&court=uksc,ukpc")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(res.status).to.equal(200);
    expect(res.body.items).to.have.length(2);
    // Both sources returned has_more:false, so nothing left to merge next time.
    expect(res.body.cursor).to.be.null;
    // "newer" (2099-06) sorts ahead of "older" (2099-01) regardless of which court it came from.
    expect(res.body.items[0].case_number).to.equal("[2099] UKPC 21");
    expect(res.body.items[1].case_number).to.equal("[2099] UKSC 20");

    await prisma.law.deleteMany({
      where: { jurisSourceId: { in: [`${UK_CASELAW_BASE}/uksc/2099/20`, `${UK_CASELAW_BASE}/ukpc/2099/21`] } },
    });
  });

  it("browse: multi-court pagination carries leftover buffer forward with no duplicates or gaps", async () => {
    // Court A has 3 items (all newer than court B's), so page 1 (limit 2) should be all-A,
    // leaving one A item buffered; page 2 should be that leftover A item followed by B's item.
    const a1 = caseHit({ slug: "uksc/2099/30", ncn: "[2099] UKSC 30", published: "2099-09-03T00:00:00Z" });
    const a2 = caseHit({ slug: "uksc/2099/31", ncn: "[2099] UKSC 31", published: "2099-09-02T00:00:00Z" });
    const a3 = caseHit({ slug: "uksc/2099/32", ncn: "[2099] UKSC 32", published: "2099-09-01T00:00:00Z" });
    const b1 = caseHit({ slug: "ukpc/2099/33", ncn: "[2099] UKPC 33", published: "2099-01-01T00:00:00Z" });

    stubFetch((init) => {
      const court = courtArgFrom(init);
      if (court === "uksc") return mcpResponse({ results: [a1, a2, a3], page: 1, has_more: false });
      return mcpResponse({ results: [b1], page: 1, has_more: false });
    });

    const page1 = await request(app)
      .get("/api/law/browse?category=uk-case-law&court=uksc,ukpc&limit=2")
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(page1.status).to.equal(200);
    expect(page1.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal([
      "[2099] UKSC 30",
      "[2099] UKSC 31",
    ]);
    expect(page1.body.cursor).to.be.a("string");

    stubFetch(() => {
      throw new Error("page 2 must be served from the leftover buffer, not a fresh MCP call");
    });

    const page2 = await request(app)
      .get(`/api/law/browse?category=uk-case-law&court=uksc,ukpc&limit=2&cursor=${encodeURIComponent(page1.body.cursor)}`)
      .set("Authorization", `Bearer ${tokenFor(ukUser)}`)
      .set("X-Organization-Id", ukOrgId);

    expect(page2.status).to.equal(200);
    expect(page2.body.items.map((i: { case_number: string }) => i.case_number)).to.deep.equal([
      "[2099] UKSC 32",
      "[2099] UKPC 33",
    ]);
    expect(page2.body.cursor).to.be.null;

    await prisma.law.deleteMany({
      where: {
        jurisSourceId: {
          in: [
            `${UK_CASELAW_BASE}/uksc/2099/30`,
            `${UK_CASELAW_BASE}/uksc/2099/31`,
            `${UK_CASELAW_BASE}/uksc/2099/32`,
            `${UK_CASELAW_BASE}/ukpc/2099/33`,
          ],
        },
      },
    });
  });
});
