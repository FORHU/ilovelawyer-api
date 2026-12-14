import type { GraphifyConnections, GraphifyGraph } from "../lib/graphify-client";

export const GRAPH_LINK_KINDS = ["DUPLICATE", "VERSION_OF", "SIMILAR_CONTENT", "SHARES_ENTITY", "REFERENCES", "SAME_THREAD", "SAME_EVENT"];

export interface GraphNodeDocument {
  id: string;
  name: string;
  mimeType: string | null;
  pageCount: number | null;
  createdAt: Date;
}

/**
 * Keeps only documents the client can see now (graphify may lag a delete or archive by a moment), drops links
 * to anything else, and puts the API's own name, page count and upload date on each node: the API is the
 * source of truth for documents, graphify only for links.
 */
export function enrichGraph(graph: GraphifyGraph, docs: GraphNodeDocument[]): GraphifyGraph {
  const byId = new Map(docs.map((d) => [d.id, d]));
  const nodes = graph.nodes
    .filter((n) => byId.has(n.key))
    .map((n) => {
      const d = byId.get(n.key)!;
      return { key: n.key, attributes: { ...n.attributes, name: d.name, mimeType: d.mimeType, pageCount: d.pageCount, uploadedAt: d.createdAt.toISOString() } };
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
