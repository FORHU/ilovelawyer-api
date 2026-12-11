/** The API's side of ilovelawyer-graphify: the callback signature (same scheme as graphify's
 * src/utils/hmac.ts), the event message, and how the client graph is trimmed to documents the client
 * can see. Pure functions only; nothing here touches the database or SQS. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { graphifyKeyMatches, signGraphifyBody, verifyGraphifySignature } from "../src/utils/graphify-signature";
import { graphifyMessage } from "../src/services/graphify-events.service";
import { enrichConnections, enrichGraph } from "../src/utils/graphify-graph";
import type { GraphifyGraph } from "../src/lib/graphify-client";
import { GRAPHIFY_USAGE_FEATURES, parseGraphifyCallback } from "../src/utils/graphify-callback";
import { summariseCaseCosts } from "../src/utils/graphify-cost";
import { BATCH_PRICE_FACTOR, billedCostUsd, estimateCostUsd } from "../src/constants/llm-pricing.constants";

const SECRET = "test-callback-secret";
const BODY = JSON.stringify({ type: "graph.updated", caseId: "c1", documentId: "d1" });
const NOW = 1_800_000_000;

describe("graphify integration", () => {
  describe("callback signature", () => {
    it("accepts its own signature", () => {
      expect(verifyGraphifySignature(BODY, signGraphifyBody(BODY, SECRET, NOW), SECRET, NOW)).to.equal(true);
    });

    it("produces graphify's header format: t=<unix seconds>,v1=<64 hex>", () => {
      const header = signGraphifyBody(BODY, SECRET, NOW);
      expect(header).to.match(/^t=1800000000,v1=[0-9a-f]{64}$/);
    });

    it("rejects a changed body, a wrong secret, an old signature and malformed headers", () => {
      const header = signGraphifyBody(BODY, SECRET, NOW);
      expect(verifyGraphifySignature(BODY + " ", header, SECRET, NOW)).to.equal(false);
      expect(verifyGraphifySignature(BODY, header, "other", NOW)).to.equal(false);
      expect(verifyGraphifySignature(BODY, header, SECRET, NOW + 301)).to.equal(false);
      expect(verifyGraphifySignature(BODY, undefined, SECRET, NOW)).to.equal(false);
      expect(verifyGraphifySignature(BODY, "t=abc,v1=zz", SECRET, NOW)).to.equal(false);
      expect(verifyGraphifySignature(BODY, header, "", NOW)).to.equal(false);
    });

    it("matches the service key in constant time and never an empty one", () => {
      expect(graphifyKeyMatches("k", "k")).to.equal(true);
      expect(graphifyKeyMatches("k2", "k")).to.equal(false);
      expect(graphifyKeyMatches("", "")).to.equal(false);
      expect(graphifyKeyMatches(undefined, "k")).to.equal(false);
    });
  });

  describe("event message", () => {
    it("adds a fresh eventId and the time to each event", () => {
      const at = new Date("2026-12-09T00:00:00.000Z");
      const a = JSON.parse(graphifyMessage({ type: "document.ready", documentId: "d1", caseId: "c1" }, at));
      const b = JSON.parse(graphifyMessage({ type: "document.ready", documentId: "d1", caseId: "c1" }, at));
      expect(a).to.include({ type: "document.ready", documentId: "d1", caseId: "c1", occurredAt: "2026-12-09T00:00:00.000Z" });
      expect(a.eventId).to.be.a("string").and.not.equal(b.eventId);
    });
  });

  describe("client graph", () => {
    const uploaded = new Date("2026-12-01T00:00:00.000Z");
    const docs = [
      { id: "a", name: "Lease (renamed).pdf", mimeType: "application/pdf", pageCount: 4, createdAt: uploaded },
      { id: "b", name: "Invoice.pdf", mimeType: "application/pdf", pageCount: 1, createdAt: uploaded },
    ];
    const graph: GraphifyGraph = {
      options: { type: "undirected" },
      attributes: { caseId: "c1", documentCount: 3, linkCount: 2 },
      nodes: [
        { key: "a", attributes: { name: "Lease.pdf", degree: 2 } },
        { key: "b", attributes: { name: "Invoice.pdf", degree: 1 } },
        { key: "gone", attributes: { name: "Deleted.pdf", degree: 1 } },
      ],
      edges: [
        { key: "ab", source: "a", target: "b", attributes: { kind: "SIMILAR_CONTENT" } },
        { key: "a-gone", source: "a", target: "gone", attributes: { kind: "DUPLICATE" } },
      ],
    };

    it("drops documents the client can't see and their links, and uses the API's names", () => {
      const out = enrichGraph(graph, docs);
      expect(out.nodes.map((n) => n.key)).to.deep.equal(["a", "b"]);
      expect(out.edges.map((e) => e.key)).to.deep.equal(["ab"]);
      expect(out.nodes[0].attributes).to.include({ name: "Lease (renamed).pdf", pageCount: 4, uploadedAt: "2026-12-01T00:00:00.000Z", degree: 2 });
      expect(out.attributes).to.include({ documentCount: 2, linkCount: 1 });
    });

    it("drops connections to documents the client can't see", () => {
      const out = enrichConnections(
        {
          documentId: "a",
          connections: [
            { document: { id: "b", name: "x", mimeType: null }, strength: 0.9, links: [] },
            { document: { id: "gone", name: "y", mimeType: null }, strength: 1, links: [] },
          ],
        },
        docs,
      );
      expect(out.connections.map((c) => c.document.id)).to.deep.equal(["b"]);
      expect(out.connections[0].document.name).to.equal("Invoice.pdf");
    });
  });

  describe("callback body", () => {
    it("reads a plain update and one carrying luna's token usage", () => {
      expect(parseGraphifyCallback(BODY)).to.include({ type: "graph.updated", caseId: "c1", documentId: "d1" });
      const withUsage = parseGraphifyCallback(
        JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "gpt-5.6-luna", calls: 2, inputTokens: 1800, outputTokens: 240 } }),
      );
      expect(withUsage!.usage).to.deep.equal({ model: "gpt-5.6-luna", calls: 2, inputTokens: 1800, outputTokens: 240, cachedInputTokens: 0, purpose: "entities", batch: false });
      const naming = parseGraphifyCallback(JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "m", calls: 1, inputTokens: 1, outputTokens: 1, purpose: "clusters" } }));
      expect(naming!.usage!.purpose).to.equal("clusters");
      expect(parseGraphifyCallback(JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "m", calls: 1, inputTokens: 1, outputTokens: 1, purpose: "other" } }))).to.equal(null);
    });

    it("reads a backfill batch's usage, a whole case at once", () => {
      const batch = parseGraphifyCallback(
        JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "gpt-5.6-luna", calls: 20_000, inputTokens: 80_000_000, outputTokens: 4_000_000, batch: true } }),
      );
      expect(batch!.usage).to.include({ batch: true, calls: 20_000, inputTokens: 80_000_000 });
    });

    it("prices a Batch API call at half the listed price", () => {
      const tokens = { inputTokens: 1_000_000, outputTokens: 100_000, cachedInputTokens: 0 };
      const listed = estimateCostUsd("gpt-5.6-luna", tokens);
      expect(listed).to.be.a("number");
      expect(billedCostUsd("gpt-5.6-luna", tokens, "batch")).to.be.closeTo(listed! * BATCH_PRICE_FACTOR, 1e-12);
      expect(billedCostUsd("gpt-5.6-luna", tokens, "direct")).to.equal(listed);
      expect(billedCostUsd("unknown-model", tokens, "batch")).to.equal(null);
    });

    it("records reading and naming under their own LlmUsage features", () => {
      expect(GRAPHIFY_USAGE_FEATURES).to.deep.equal({ entities: "graphifyEntities", clusters: "graphifyClusters" });
    });

    it("refuses bad JSON, other types and impossible token counts", () => {
      expect(parseGraphifyCallback("{nope")).to.equal(null);
      expect(parseGraphifyCallback(JSON.stringify({ type: "graph.deleted", caseId: "c1" }))).to.equal(null);
      expect(parseGraphifyCallback(JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "m", calls: 1, inputTokens: -5, outputTokens: 1 } }))).to.equal(null);
      expect(parseGraphifyCallback(JSON.stringify({ type: "graph.updated", caseId: "c1", usage: { model: "m", calls: 0, inputTokens: 5, outputTokens: 1 } }))).to.equal(null);
    });
  });

  describe("cost per case", () => {
    const cost = (caseId: string, totalUsd: number) => ({ caseId, entitiesUsd: totalUsd, clustersUsd: 0, totalUsd, calls: 1 });

    it("summarises per-case spend and lists the cases over budget, dearest first", () => {
      const s = summariseCaseCosts([cost("a", 0.1), cost("b", 0.9), cost("c", 0.3), cost("d", 0.6)], 0.5);
      expect(s).to.include({ cases: 4, medianUsd: 0.3, p95Usd: 0.9, maxUsd: 0.9 });
      expect(s.totalUsd).to.be.closeTo(1.9, 1e-9);
      expect(s.meanUsd).to.be.closeTo(0.475, 1e-9);
      expect(s.overBudget.map((c) => c.caseId)).to.deep.equal(["b", "d"]);
    });

    it("has nothing to say about no cases", () => {
      expect(summariseCaseCosts([])).to.deep.equal({ cases: 0, totalUsd: 0, meanUsd: null, medianUsd: null, p95Usd: null, maxUsd: null, overBudget: [] });
    });
  });
});
