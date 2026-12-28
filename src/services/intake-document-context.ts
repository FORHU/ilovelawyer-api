import GraphifyClient, { graphifyEnabled } from "../lib/graphify-client";
import { attachedDocumentText, buildFactExcerptPack, PASSAGE_CHARS, TOTAL_PASSAGE_BUDGET, wrapExtractedText, type ReadyDoc } from "../utils/case-document-excerpts";
import type { IntakeDocumentInput } from "../utils/client-intake-extract";
import { documentHandles, excerptsWithHandles } from "../utils/case-document-handles";
import logger from "../utils/logger";
import { GRAPH_LINK_KINDS } from "../utils/graphify-graph";
import { isRecording, nameForPrompt } from "../utils/recording";
import { currentDocumentEdges } from "../utils/intake-document-provenance";
import { verifiedIntakeMentions } from "./intake-graph-mentions";

const CHAT_EXCERPT_CHARS = 12_000;
/** Filling the rest of the chat's room must not push a later document out of it. */
const CHAT_FILL_PASSAGES = Math.floor(CHAT_EXCERPT_CHARS / (PASSAGE_CHARS + 60));
/** The text of the documents attached to a chat message, shared between them, ahead of the excerpts. */
const ATTACHED_CHARS = 8_000;
const MAX_ATTACHED = 4;
const INDEX_TIMEOUT_MS = 1_500;

/** Graphify indexes a case asynchronously. Only pass references to documents still
 * active and READY in the access-checked case. Graph labels are leads to check in
 * the cited documents. They do not establish anyone's role or a fact for the brief. */
async function documentLinks(caseId: string, ready: IntakeDocumentInput[]): Promise<string> {
  if (!graphifyEnabled()) return "";
  try {
    const graph = await GraphifyClient.caseGraph(caseId, {}, INDEX_TIMEOUT_MS);
    if (graph.attributes.caseId !== caseId) return "";
    const handles = new Map(Array.from(documentHandles(ready), ([handle, doc]) => [doc.id, handle]));
    const links = [];
    for (const edge of currentDocumentEdges(graph, caseId, ready)) {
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

/** The same bounded passages are used both to instruct the reader and to resolve its citations. */
export async function intakeReaderEvidence(caseId: string, ready: IntakeDocumentInput[]) {
  const [pack, links, mentions] = await Promise.all([buildFactExcerptPack(ready, TOTAL_PASSAGE_BUDGET), documentLinks(caseId, ready), verifiedIntakeMentions(caseId, ready, "")]);
  const included = [...pack.passages];
  const extra = mentions.flatMap(m => {
    if (included.some(p => p.chunkIds.includes(m.chunkId) && p.text.includes(m.quote))) return [];
    const start = Math.max(0, m.passage.indexOf(m.quote) - 240);
    const passage = { id: m.chunkId, caseDocumentId: m.documentId, pageNumber: m.page, chunkIds: [m.chunkId], text: m.passage.slice(start, start + 800) };
    included.push(passage);
    return [passage];
  }).slice(0, 8);
  const passages = [...pack.passages, ...extra].map((p, i) => ({ ...p, handle: `P${i + 1}` }));
  const documents = ready.map(d => ({ ...d, passages: passages.filter(p => p.caseDocumentId === d.id && d.extractionRevision) }));
  const lines = documents.flatMap((d, i) => d.passages.map(p =>
    JSON.stringify({ passage: p.handle, document: `D${i + 1}`, page: p.pageNumber, text: p.text })));
  const context = wrapExtractedText("Cite a document with its passage handle and a verbatim quote. Preserve who said what, negation, conditions and estimates.",
    [...lines, ...(links ? [`Document index (possible connections only): ${links}`] : [])].join("\n"));
  return { documents, context };
}

export async function intakeDocumentContext(
  caseId: string,
  ready: ReadyDoc[],
  mode: "chat" | "extraction",
  attachedIds: readonly string[] = [],
): Promise<string> {
  if (!ready.length) return "";
  // Only documents of this case that are read: an id the client sent for anything else adds nothing.
  const attached = mode === "chat" ? ready.filter((doc) => attachedIds.includes(doc.id)).slice(0, MAX_ATTACHED) : [];
  const [pack, links, attachedText] = await Promise.all([
    buildFactExcerptPack(ready, mode === "chat" ? CHAT_FILL_PASSAGES : TOTAL_PASSAGE_BUDGET),
    documentLinks(caseId, ready),
    attached.length ? attachedDocumentText(attached, Math.floor(ATTACHED_CHARS / attached.length)) : Promise.resolve(""),
  ]);
  const text = mode === "chat" ? pack.text.slice(0, CHAT_EXCERPT_CHARS) : pack.text;
  const index = links ? `\nDocument index (possible connections only): ${links}` : "";
  const handles = documentHandles(ready);
  const documents = Array.from(handles, ([handle, doc]) => `${handle}: ${nameForPrompt(doc)}`).join("\n");
  const handleOf = new Map(Array.from(handles, ([handle, doc]) => [doc.id, handle]));
  const attachedBlock = attachedText
    ? `\nAttached to this message: ${attached.map((doc) => handleOf.get(doc.id)).join(", ")}. Their text:\n${excerptsWithHandles(attachedText, ready)}\n\nExcerpts from the case's documents:`
    : "";
  return wrapExtractedText(
    "Check the excerpts before asking the client to repeat a detail. When the client attaches a document to their message, answer about that document from its text first. Use the document index to locate evidence. Verify each claim in the source text. A shared name or link alone establishes no role, event or amount. Preserve a contrary document as its own account when the client corrects theirs." +
      (ready.some(isRecording) ? " Call a transcript of a recording \"the recording\". When a name or number in it is close to what the client typed or another document shows, use theirs and don't treat it as a disagreement." : ""),
    `${documents}${attachedBlock}\n${excerptsWithHandles(text, ready)}${index}`
  );
}

/** A chat reply can still use its transcript and saved file if indexing is unavailable. */
export async function chatDocumentContext(caseId: string, ready: ReadyDoc[], attachedIds: readonly string[] = []): Promise<string> {
  try {
    return await intakeDocumentContext(caseId, ready, "chat", attachedIds);
  } catch {
    logger.warn("Intake: document excerpts unavailable for chat", { caseId });
    return "";
  }
}
