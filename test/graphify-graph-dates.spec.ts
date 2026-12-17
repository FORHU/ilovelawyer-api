/** The day each document is about, for the client graph's "By date". Pure. */
import { expect } from "chai";
import { describe, it } from "mocha";
import { documentDates, enrichGraph, type DatedEvent } from "../src/utils/graphify-graph";
import type { GraphifyGraph } from "../src/lib/graphify-client";

const doc = (id: string, uploaded = "2026-12-15") => ({ id, name: `${id}.pdf`, mimeType: "application/pdf", pageCount: 1, createdAt: new Date(`${uploaded}T08:00:00.000Z`) });
const event = (date: string | null, ...documentIds: string[]): DatedEvent => ({
  date, datePrecision: date ? "DAY" : "UNKNOWN", links: documentIds.map((itemId) => ({ kind: "DOCUMENT", itemId })),
});

describe("document dates for the client graph", () => {
  it("takes the latest date found in a document that had already happened when it was uploaded", () => {
    const dates = documentDates(
      [event("2025-03-01", "letter"), event("2026-12-14", "letter"), event("2026-12-21", "letter"), event("2025-04-01", "receipt")],
      [doc("letter"), doc("receipt")],
    );
    expect(Object.fromEntries(dates)).to.deep.equal({ letter: "2026-12-14", receipt: "2025-04-01" });
  });

  it("leaves out a document whose only dates are still to come, or are vague", () => {
    const dates = documentDates(
      [event("2027-01-10", "notice"), { date: "2025-05", datePrecision: "MONTH", links: [{ kind: "DOCUMENT", itemId: "vague" }] }, event(null, "vague")],
      [doc("notice"), doc("vague")],
    );
    expect(dates.size).to.equal(0);
  });

  it("ignores links to anything but a document on the graph", () => {
    const dates = documentDates(
      [{ date: "2025-03-01", datePrecision: "DAY", links: [{ kind: "MISSING", itemId: "a" }, { kind: "DOCUMENT", itemId: "gone" }] }],
      [doc("a")],
    );
    expect(dates.size).to.equal(0);
  });

  it("puts the day on each node, and null where there is none", () => {
    const graph = {
      options: {}, attributes: {}, edges: [],
      nodes: [{ key: "a", attributes: {} }, { key: "b", attributes: {} }],
    } as unknown as GraphifyGraph;
    const result = enrichGraph(graph, [doc("a"), doc("b")], new Map([["a", "2025-03-01"]]));
    expect(result.nodes.map((n) => n.attributes.documentDate)).to.deep.equal(["2025-03-01", null]);
  });
});
