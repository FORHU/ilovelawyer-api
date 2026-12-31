import type { GraphifyGraph } from "../lib/graphify-client";
import type { IntakeSource } from "../types/client-intake";

/** Changing the rules invalidates all stored readings, including pre-validation snapshots. */
export const INTAKE_SOURCE_VALIDATION_VERSION = 1;
export type DocumentRevision = { id: string; extractionRevision?: string | null };

export function currentDocumentEdges(graph: GraphifyGraph | null, caseId: string | null, documents: DocumentRevision[]) {
  if (!graph || !caseId || graph.attributes.caseId !== caseId) return [];
  const revisions = new Map(documents.filter(d => d.extractionRevision).map(d => [d.id, d.extractionRevision]));
  const current = new Set(graph.nodes.filter(n => revisions.has(n.key) && revisions.get(n.key) === n.attributes.extractionRevision).map(n => n.key));
  return graph.edges.filter(e => current.has(e.source) && current.has(e.target));
}

export function currentDocumentSource(source: IntakeSource, documents: DocumentRevision[]) {
  return source.kind === "DOCUMENT" && !!source.quote?.trim() && !!source.chunkIds?.length && !!source.extractionRevision &&
    documents.some(d => d.id === source.documentId && d.extractionRevision === source.extractionRevision);
}

export function containsSourceQuote(passage: string, quote: unknown): quote is string {
  return typeof quote === "string" && !!quote.trim() && passage.includes(quote);
}
