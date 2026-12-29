/** B2: the case summary in the client's own words, shown to them in place of the AI's, while the
 * AI's is kept for the lawyer to compare. No live Postgres: services are monkeypatched. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import { openClientSummary, sealClientSummary, withClientSummary } from "../src/utils/client-summary";

const filingAudit = require("../src/services/client-filing-audit.service");

const workspace: ClientWorkspace = { id: "org-personal", role: "OWNER", tenantCode: "UK" };

const stashed: (() => void)[] = [];
function stub(target: any, key: string, fn: unknown) {
  const saved = target[key];
  target[key] = fn;
  stashed.push(() => (target[key] = saved));
}

describe("Client's own summary (B2)", () => {
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("withClientSummary", () => {
    const edited = new Date("2026-12-20T10:00:00Z");

    it("shows the AI's summary, marked as the AI's, until the client edits it", () => {
      expect(withClientSummary({ summary: "The AI's version." }, { clientSummary: null })).to.deep.equal({ summary: "The AI's version.", summaryBy: "AI" });
      expect(withClientSummary({ summary: null }, null)).to.deep.equal({ summary: null, summaryBy: null });
    });

    it("puts the client's version in its place, with the AI's beside it", () => {
      const stored = { clientSummary: sealClientSummary("In my words."), clientSummaryAt: edited, generatedAt: new Date("2026-12-19T10:00:00Z") };
      expect(withClientSummary({ summary: "The AI's version." }, stored)).to.deep.equal({
        summary: "In my words.", summaryBy: "CLIENT", aiSummary: "The AI's version.", aiSummaryNewer: false,
      });
    });

    it("says when the AI read the case again after the client's edit", () => {
      const stored = { clientSummary: sealClientSummary("In my words."), clientSummaryAt: edited, generatedAt: new Date("2026-12-21T10:00:00Z") };
      expect(withClientSummary({ summary: "Newer AI version." }, stored).aiSummaryNewer).to.equal(true);
    });

    it("keeps the client's version even before the AI has written one", () => {
      const stored = { clientSummary: sealClientSummary("In my words."), clientSummaryAt: edited, generatedAt: null };
      expect(withClientSummary({ summary: null }, stored)).to.include({ summary: "In my words.", summaryBy: "CLIENT", aiSummary: null, aiSummaryNewer: false });
    });
  });

  describe("ClientIntakeSvc.setClientSummary", () => {
    let saved: (string | null)[];
    beforeEach(() => {
      saved = [];
      stub(ClientIntakeSvc, "assertOwned", async () => undefined);
      stub(filingAudit, "assertCaseFilingReviewed", async () => undefined);
      stub(ClientIntakeRepo, "saveClientSummary", async (_caseId: string, sealed: string | null) => { saved.push(sealed); });
      stub(ClientIntakeSvc, "get", async () => ({ summary: "shown" }));
    });

    it("saves the trimmed text, sealed, and returns the intake", async () => {
      const intake = await ClientIntakeSvc.setClientSummary(workspace, "client", "case-1", "  In my words.  ");
      expect(openClientSummary(saved[0])).to.equal("In my words.");
      expect(intake).to.deep.equal({ summary: "shown" });
    });

    it("goes back to the AI's with null or blank text", async () => {
      await ClientIntakeSvc.setClientSummary(workspace, "client", "case-1", null);
      await ClientIntakeSvc.setClientSummary(workspace, "client", "case-1", "   ");
      expect(saved).to.deep.equal([null, null]);
    });

    it("masks a Korean resident number on a KR case", async () => {
      await ClientIntakeSvc.setClientSummary({ ...workspace, tenantCode: "KR" }, "client", "case-1", "주민번호 900101-1234567 입니다.");
      expect(openClientSummary(saved[0])).to.not.include("1234567");
    });
  });

  describe("PUT /api/client/cases/:caseId/intake/summary", () => {
    let calls: any[];
    const put = (body: object) =>
      request(app)
        .put("/api/client/cases/case-1/intake/summary")
        .set({ Authorization: `Bearer ${loginToken("client").accessToken}` })
        .send(body);

    beforeEach(() => {
      calls = [];
      stub(prisma.user, "findUnique", async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" }));
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      stub(ClientIntakeSvc, "setClientSummary", async (...args: any[]) => {
        calls.push(args.slice(1));
        return { summary: args[3] || "AI", summaryBy: args[3] ? "CLIENT" : "AI", people: [], facts: [] };
      });
    });

    it("saves the client's summary and replies with the intake", async () => {
      const res = await put({ summary: "In my words." });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ summary: "In my words.", summaryBy: "CLIENT" });
      expect(calls).to.deep.equal([["client", "case-1", "In my words."]]);
    });

    it("goes back to the AI's with null or an empty string", async () => {
      expect((await put({ summary: null })).status).to.equal(200);
      expect((await put({ summary: "" })).status).to.equal(200);
      expect(calls.map((c) => c[2])).to.deep.equal([null, ""]);
    });

    it("400s a body without a summary, or one too long", async () => {
      expect((await put({})).status).to.equal(400);
      expect((await put({ summary: "x".repeat(2001) })).status).to.equal(400);
      expect(calls).to.be.empty;
    });
  });
});
