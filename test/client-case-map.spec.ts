/** The client app's case map service: what GET /map returns and how the map visit is stored. The data
 * reads are swapped for in-memory ones (caseMapReads), so nothing here touches the database or graphify. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import ClientCaseMapSvc, { caseMapReads, readGraph } from "../src/services/client-case-map.service";
import type { ClientWorkspace } from "../src/services/client-case.service";
import type { GraphifyGraph } from "../src/lib/graphify-client";
import HttpError from "../src/utils/http-error";

const workspace: ClientWorkspace = { id: "org-1", role: "OWNER", tenantCode: "UK" };
const NOW = new Date("2026-12-16T09:00:00.000Z");
const graph = (finishedAt: string | null): GraphifyGraph => ({
  options: {},
  attributes: { build: { version: 1, finishedAt } },
  nodes: [
    { key: "d1", attributes: { entities: [{ type: "PERSON", name: "Han" }, { type: "DATE", name: "May" }, { type: "PERSON", name: "Han" }] } },
    { key: "d2", attributes: {} },
  ],
  edges: [{ key: "e1", source: "d1", target: "d2", attributes: { kind: "REFERENCES", weight: 0.4 } }],
});

describe("client case map service", () => {
  const saved = { ...caseMapReads };
  let visits: Map<string, Date>;
  let graphResult: () => Promise<Awaited<ReturnType<typeof caseMapReads.graph>>>;

  beforeEach(() => {
    visits = new Map();
    graphResult = () => readGraph(async () => graph("2026-12-15T00:00:00.000Z"));
    Object.assign(caseMapReads, {
      loadCase: async (_w: ClientWorkspace, caseId: string) => {
        if (caseId !== "case-1") throw new HttpError("Case not found", 404);
        return { documents: [] } as any;
      },
      documents: async () => [
        { id: "d1", name: "Lease.pdf", mimeType: "application/pdf", pageCount: 2, uploadedAt: new Date("2026-12-10T00:00:00Z"), evidenceSource: null, note: null },
        { id: "d2", name: "Photo.jpg", mimeType: "image/jpeg", pageCount: null, uploadedAt: new Date("2026-12-11T00:00:00Z"), evidenceSource: null, note: null },
      ],
      missing: async () => [{ id: "m1", label: "Deposit receipt", detail: null, createdAt: new Date("2026-12-12T00:00:00Z"), status: "OPEN", filledByDocumentId: null, clientDismissedAt: null }],
      dates: async () => [{ id: "t1", title: "Hearing", date: "2026-12-20", datePrecision: "DAY", explanation: null, source: "lawyer", addedAt: new Date("2026-12-01T00:00:00Z") }],
      graph: () => graphResult(),
      lawyerOpenedAt: async () => null,
      lastVisit: async (caseId: string, userId: string) => visits.get(`${caseId}/${userId}`) ?? null,
      storeVisit: async (caseId: string, userId: string, at: Date) => {
        visits.set(`${caseId}/${userId}`, at);
      },
    });
  });
  afterEach(() => Object.assign(caseMapReads, saved));

  it("returns documents, missing items and dates for the client's case", async () => {
    const map = await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW);
    expect(map.items.map((i) => i.id)).to.deep.equal(["doc:d1", "doc:d2", "missing:m1", "date:t1"]);
    expect(map.items.find((i) => i.id === "date:t1")!.status).to.equal("need");
    expect(map.items[0].people).to.deep.equal(["Han"]);
    expect(map.links).to.deep.equal([{ id: "e1", source: "doc:d1", target: "doc:d2", kind: "REFERENCES", weight: 0.4 }]);
    expect(map).to.include({ graph: "ready", previousVisitAt: null });
  });

  it("another client's case is 404", async () => {
    const err = await ClientCaseMapSvc.caseMap(workspace, "u1", "case-2", NOW).catch((e) => e);
    expect(err).to.be.instanceOf(HttpError);
    expect(err.status ?? err.statusCode).to.equal(404);
  });

  it("graphify disabled still returns items, with no links", async () => {
    graphResult = () => readGraph(async () => { throw new HttpError("off", 404, "GRAPHIFY_DISABLED"); });
    const map = await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW);
    expect(map.graph).to.equal("disabled");
    expect(map.links).to.deep.equal([]);
    expect(map.items).to.have.length(4);
  });

  it("graphify error still returns items", async () => {
    graphResult = () => readGraph(async () => { throw new HttpError("down", 503, "GRAPHIFY_UNAVAILABLE"); });
    const map = await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW);
    expect(map.graph).to.equal("error");
    expect(map.items).to.have.length(4);
  });

  it("a graph whose first build hasn't finished is building", async () => {
    graphResult = () => readGraph(async () => graph(null));
    expect((await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW)).graph).to.equal("building");
  });

  describe("last visit", () => {
    it("GET does not change the visit", async () => {
      await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW);
      expect(visits.size).to.equal(0);
    });

    it("first POST returns null", async () => {
      expect(await ClientCaseMapSvc.markVisit(workspace, "u1", "case-1", NOW)).to.deep.equal({ previousVisitAt: null });
    });

    it("POST returns the previous visit and stores now; GET then carries it", async () => {
      const earlier = new Date("2026-12-14T00:00:00.000Z");
      await ClientCaseMapSvc.markVisit(workspace, "u1", "case-1", earlier);
      expect(await ClientCaseMapSvc.markVisit(workspace, "u1", "case-1", NOW)).to.deep.equal({ previousVisitAt: earlier.toISOString() });
      expect(visits.get("case-1/u1")).to.deep.equal(NOW);
      expect((await ClientCaseMapSvc.caseMap(workspace, "u1", "case-1", NOW)).previousVisitAt).to.equal(NOW.toISOString());
    });

    it("POST on another client's case is 404 and stores nothing", async () => {
      expect(await ClientCaseMapSvc.markVisit(workspace, "u1", "case-2", NOW).catch((e) => e)).to.be.instanceOf(HttpError);
      expect(visits.size).to.equal(0);
    });
  });
});
