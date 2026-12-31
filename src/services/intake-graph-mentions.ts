import GraphifyClient, { graphifyEnabled } from "../lib/graphify-client";
import prisma from "../lib/prisma";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import { containsSourceQuote, type DocumentRevision } from "../utils/intake-document-provenance";

/** Graphify supplies an index into the case. Resolve its revision, quote and page against
 * active documents and the API's own extracted chunks before exposing it to any reader. */
export async function verifiedIntakeMentions(caseId: string | null, ready: DocumentRevision[], query: string) {
  if (!caseId || !graphifyEnabled() || !ready.length) return [];
  try {
    const result = await GraphifyClient.evidenceMentions(caseId, query, query ? 40 : 250);
    if (result.caseId !== caseId) return [];
    const revision = new Map(ready.map(d => [d.id, d.extractionRevision]));
    const found = result.mentions.filter(m => m.revision && revision.get(m.documentId) === m.revision);
    if (!found.length) return [];
    const keys = await prisma.caseDocumentChunk.findMany({
      where: { OR: found.map(m => ({ caseDocumentId: m.documentId, chunkIndex: m.chunkIndex })) }, select: { id: true },
    });
    const texts = await DocumentChunkRepo.findTextsByIds(keys.map(k => k.id));
    return found.flatMap(m => {
      const p = texts.find(c => c.caseDocumentId === m.documentId && c.chunkIndex === m.chunkIndex && containsSourceQuote(c.chunkText, m.quote));
      return p ? [{ ...m, page: p.pageNumber, passage: p.chunkText, chunkId: p.id }] : [];
    });
  } catch { return []; }
}
