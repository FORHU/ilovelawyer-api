import GraphifyClient, { graphifyEnabled } from "../lib/graphify-client";
import { buildFactExcerptPack, wrapExtractedText, type ReadyDoc } from "../utils/case-document-excerpts";
import { documentHandles, excerptsWithHandles } from "../utils/case-document-handles";
import logger from "../utils/logger";
import { GRAPH_LINK_KINDS } from "../utils/graphify-graph";

const CHAT_EXCERPT_CHARS = 12_000;
const INDEX_TIMEOUT_MS = 1_500;

/** Graphify indexes a case asynchronously. Only pass references to documents still
 * active and READY in the access-checked case. Graph labels are leads to check in
 * the cited documents. They do not establish anyone's role or a fact for the brief. */
async function documentLinks(caseId: string, ready: ReadyDoc[]): Promise<string> {
  if (!graphifyEnabled()) return "";
  try {
    const graph = await GraphifyClient.caseGraph(caseId, {}, INDEX_TIMEOUT_MS);
    if (graph.attributes.caseId !== caseId) return "";
    const handles = new Map(Array.from(documentHandles(ready), ([handle, doc]) => [doc.id, handle]));
    const links = [];
    for (const edge of graph.edges) {
      const from = handles.get(edge.source), to = handles.get(edge.target), kind = edge.attributes.kind;
      if (from && to && typeof kind === "string" && GRAPH_LINK_KINDS.includes(kind)) links.push({ from, to, kind });
      if (links.length === 32) break;
    }
    // Graphify's entity labels and edge explanations can be inferred. Keep names
    // and other factual text in the attributed excerpts that the client can inspect.
    return links.length ? JSON.stringify(links) : "";
  } catch {
    // Excerpts and chat remain available while the optional index is offline.
    return "";
  }
}

export async function intakeDocumentContext(caseId: string, ready: ReadyDoc[], mode: "chat" | "extraction"): Promise<string> {
  if (!ready.length) return "";
  const [pack, links] = await Promise.all([buildFactExcerptPack(ready), documentLinks(caseId, ready)]);
  const text = mode === "chat" ? pack.text.slice(0, CHAT_EXCERPT_CHARS) : pack.text;
  const index = links ? `\nDocument index (possible connections only): ${links}` : "";
  const documents = Array.from(documentHandles(ready), ([handle, doc]) => `${handle}: ${doc.name}`).join("\n");
  return wrapExtractedText(
    "Check the excerpts before asking the client to repeat a detail. Use the document index to locate evidence. Verify each claim in the source text. A shared name or link alone establishes no role, event or amount. Preserve a contrary document as its own account when the client corrects theirs.",
    `${documents}\n${excerptsWithHandles(text, ready)}${index}`
  );
}

/** A chat reply can still use its transcript and saved file if indexing is unavailable. */
export async function chatDocumentContext(caseId: string, ready: ReadyDoc[]): Promise<string> {
  try {
    return await intakeDocumentContext(caseId, ready, "chat");
  } catch {
    logger.warn("Intake: document excerpts unavailable for chat", { caseId });
    return "";
  }
}
