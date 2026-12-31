import type { GraphifyConnections, GraphifyGraph } from "../lib/graphify-client";

export const GRAPH_LINK_KINDS = ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SHARES_ENTITY", "REFERENCES", "SAME_THREAD", "SAME_EVENT"];

export interface GraphNodeDocument {
  id: string;
  name: string;
  mimeType: string | null;
  pageCount: number | null;
  createdAt: Date;
}

/** A dated timeline entry and the documents it was found in, as ClientTimeline lists it. */
export interface DatedEvent {
  date: string | null;
  datePrecision: string;
  links: { kind: string; itemId: string }[];
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The day each document is about, for the client graph's "By date": the latest day-precise date the case
 * timeline found in it that is on or before the day it was uploaded. A letter written on 14 December that
 * recalls a tenancy from 2025 and asks for a reply by the 21st is about the 14th when that date was found,
 * and about the last thing that had happened when it was not; a date still to come (the reply-by date, a
 * hearing) is never a document's own. A document with no such date is left out, and groups by upload day.
 */
export function documentDates(events: DatedEvent[], docs: GraphNodeDocument[]): Map<string, string> {
  const uploaded = new Map(docs.map((d) => [d.id, d.createdAt.toISOString().slice(0, 10)]));
  const result = new Map<string, string>();
  for (const event of events) {
    if (event.datePrecision !== "DAY" || !event.date || !DAY.test(event.date)) continue;
    for (const link of event.links) {
      if (link.kind !== "DOCUMENT") continue;
      const day = uploaded.get(link.itemId);
      if (!day || event.date > day) continue;
      const best = result.get(link.itemId);
      if (!best || event.date > best) result.set(link.itemId, event.date);
    }
  }
  return result;
}

/**
 * Keeps only documents the client can see now (graphify may lag a delete or archive by a moment), drops links
 * to anything else, and puts the API's own name, page count, upload date and the day the document is about
 * (null when unknown) on each node: the API is the source of truth for documents, graphify only for links.
 */
export function enrichGraph(graph: GraphifyGraph, docs: GraphNodeDocument[], dates: ReadonlyMap<string, string> = new Map()): GraphifyGraph {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const nodes = graph.nodes
    .filter((n) => byId.has(n.key))
    .map((n) => {
      const d = byId.get(n.key)!;
      return {
        key: n.key,
        attributes: { ...n.attributes, name: d.name, mimeType: d.mimeType, pageCount: d.pageCount, uploadedAt: d.createdAt.toISOString(), documentDate: dates.get(d.id) ?? null },
      };
    });
  const edges = graph.edges.filter((e) => byId.has(e.source) && byId.has(e.target));
  return { ...graph, attributes: { ...graph.attributes, documentCount: nodes.length, linkCount: edges.length }, nodes, edges };
}

export function enrichConnections(result: GraphifyConnections, docs: GraphNodeDocument[]): GraphifyConnections {
  const byId = new Map(docs.map((d) => [d.id, d]));
  return {
    ...result,
    connections: result.connections
      .filter((c) => byId.has(c.document.id))
      .map((c) => {
        const d = byId.get(c.document.id)!;
        return { ...c, document: { ...c.document, name: d.name, mimeType: d.mimeType, pageCount: d.pageCount, uploadedAt: d.createdAt.toISOString() } };
      }),
  };
}
