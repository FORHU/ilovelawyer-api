import ClientCaseSvc, { type ClientWorkspace } from "./client-case.service";
import ClientIntakeSvc from "./client-intake.service";
import GraphifyClient, { graphifyEnabled } from "../lib/graphify-client";
import prisma from "../lib/prisma";
import DocumentChunkRepo from "../repositories/document-chunk.repository";
import DocumentChunkSvc from "./document-chunk.service";
import { matchingIntakePassages } from "../utils/intake-document-search";
import { buildFactExcerptPack } from "../utils/case-document-excerpts";
import type { IntakeSource } from "../types/client-intake";
import { currentDocumentEdges, currentDocumentSource } from "../utils/intake-document-provenance";
import { withDocumentRevisions } from "../repositories/client-intake.repository";
import { verifiedIntakeMentions } from "./intake-graph-mentions";

type Doc = {id:string;name:string;ragStatus:string;caseId:string|null;extractionRevision:string|null};
type EvidenceScope = { organizationId: string; userId: string; conversationId: string };
type Passage = { documentId: string; name: string; extractionRevision: string | null; chunkIds: string[]; page: number | null; text: string };

function pack(passages: Passage[], budget: number, allowed: Set<string>) {
  const lines = new Set<string>();
  for (const passage of passages) {
    if (!allowed.has(passage.documentId) || !passage.text.trim()) continue;
    const line = JSON.stringify({ ...passage, text: passage.text.slice(0, 2200) });
    if (lines.has(line) || line.length + 1 > budget) continue;
    lines.add(line);
    budget -= line.length + 1;
  }
  return [...lines].join("\n");
}

export async function conversationEvidence(caseId: string | null, docs: Doc[], query: string, attachments: string[], scope: EvidenceScope) {
  if (!docs.length) return "";
  const permitted = async () => withDocumentRevisions(await prisma.document.findMany({
    where: { id: { in: docs.map(d => d.id) }, organizationId: scope.organizationId, userId: scope.userId, status: "ACTIVE", ragStatus: "READY",
      OR: [...(caseId ? [{ caseId }] : []), { caseId: null, conversationUpload: { conversationId: scope.conversationId } }] },
    select: { id: true, name: true, caseId: true, ragStatus: true, extractionRevision: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  }));
  const ready = await permitted();
  if (!ready.length) return "";
  const selected = ready.filter(d => attachments.includes(d.id) || !d.caseId);
  const [links, semantic, graph, lexical, direct] = await Promise.all([
    verifiedIntakeMentions(caseId,ready.filter(d => d.caseId === caseId),query),
    caseId && query ? DocumentChunkSvc.relevantChunksForCase(caseId,query).catch(() => null) : null,
    caseId && graphifyEnabled() ? GraphifyClient.caseGraph(caseId,{},1500).catch(()=>null) : null,
    query ? matchingIntakePassages(ready.map(d => d.id), query) : [],
    Promise.all(selected.slice(-8).map(d => DocumentChunkSvc.relevantChunksForDocument(d.id, query || d.name, 6).catch(() => null))),
  ]);
  const chunkIds=[...new Set([...direct.flatMap(r=>r?.caseDocumentChunkIds ?? []),...(semantic?.caseDocumentChunkIds ?? [])])];
  const docsById=new Map(ready.map(d=>[d.id,d]));
  function citation(documentId: string, chunkIds: string[], page: number | null, text: string): Passage {
    const doc = docsById.get(documentId)!;
    return { documentId, name: doc.name, extractionRevision: doc.extractionRevision, chunkIds, page, text };
  }
  const passages = [...lexical, ...await DocumentChunkRepo.findTextsByIds(chunkIds)].filter(r => docsById.has(r.caseDocumentId))
    .map(r => citation(r.caseDocumentId, [r.id], r.pageNumber, r.chunkText));
  const linked = links.map(m => citation(m.documentId, [m.chunkId], m.page, m.quote));
  const candidates = [...linked.slice(0,6),...passages];
  if (!candidates.length) {
    const fallback = await buildFactExcerptPack(selected.length ? selected : ready);
    for (const p of fallback.passages) candidates.push(citation(p.caseDocumentId, p.chunkIds, p.pageNumber, p.text));
  }
  // The read can span a long extraction. Do not return content from a document refiled,
  // removed, or re-extracted during ranking, even when its chunk IDs still resolve.
  const current = (await permitted()).filter(d => docsById.get(d.id)?.extractionRevision === d.extractionRevision);
  const allowed = new Set(current.map(d => d.id));
  const connections = currentDocumentEdges(graph, caseId, current.filter(d => d.caseId === caseId)).slice(0,40).map(e=>({from:e.source,to:e.target,kind:e.attributes.kind,provenance:e.attributes.provenance}));
  const graphContext = connections.length ? JSON.stringify({documentConnections:connections})+"\n" : "";
  return graphContext + pack(candidates, 20000 - graphContext.length, allowed);
}

export async function caseIntakeMap(workspace:ClientWorkspace,caseId:string) {
  const row=await ClientCaseSvc.load(workspace,caseId);
  const listDocuments = async () => withDocumentRevisions(await prisma.document.findMany({where:{caseId,organizationId:workspace.id,status:"ACTIVE"},
    select:{id:true,name:true,caseId:true,ragStatus:true,extractionRevision:true}}));
  const available = await listDocuments();
  const [intake,found,graph,chat]=await Promise.all([
    ClientIntakeSvc.get(workspace,caseId),verifiedIntakeMentions(caseId,available.filter(d => d.ragStatus === "READY"),""),
    graphifyEnabled() ? GraphifyClient.caseGraph(caseId,{},1500).catch(()=>null) : null,
    prisma.intakeMessage.findMany({where:{caseId,role:"user"},select:{id:true}}),
  ]);
  const documents = await listDocuments();
  const ready = documents.filter(d => d.ragStatus === "READY");
  const nodes=new Map<string,{id:string;kind:string;label:string}>();
  const edges=new Map<string,{from:string;to:string;label:string}>();
  const sources:{nodeId:string;messageId?:string;documentId?:string;page?:number;quote?:string;extractionRevision?:string;chunkIds?:string[]}[]=[];
  const messageIds=new Set(chat.map(m=>m.id));
  const node=(id:string,kind:string,label:string)=>nodes.set(id,{id,kind,label});
  const edge=(from:string,to:string,label:string)=>edges.set(JSON.stringify([from,to,label]),{from,to,label});
  node(caseId,"case",row.caseName);
  for (const d of documents) { node(d.id,"document",d.name); edge(caseId,d.id,"document");sources.push({nodeId:d.id,documentId:d.id}); }
  function statement(kind:string,item:{id:string;sources:IntakeSource[]},label:string) {
    const id=kind+":"+item.id;
    const valid = item.sources.filter(s => s.kind === "CASE_DETAILS" || currentDocumentSource(s, ready) ||
      (s.kind === "CLIENT" && s.messageId && messageIds.has(s.messageId)));
    if (item.sources.length !== valid.length || (kind === "conflict" && valid.length < 2)) return;
    node(id,kind,label);edge(caseId,id,kind);
    for (const s of valid) {
      if (s.documentId && documents.some(d=>d.id===s.documentId)) {
        edge(id,s.documentId,"source"); sources.push({nodeId:id,documentId:s.documentId,page:s.page ?? undefined,
          quote:s.quote,extractionRevision:s.extractionRevision,chunkIds:s.chunkIds});
      } else if (s.messageId && messageIds.has(s.messageId)) {
        const key="message:"+s.messageId;node(key,"message","Client account");edge(id,key,"source");
        sources.push({nodeId:id,messageId:s.messageId},{nodeId:key,messageId:s.messageId});
      }
    }
  }
  for (const p of intake.people) statement("person",{...p,id:p.id || p.name.toLowerCase()+"-"+p.role},p.name+(p.role && p.role.toLowerCase() !== p.name.toLowerCase() ? " · "+p.role : ""));
  for (const e of intake.timeline) statement("event",e,e.text);
  for (const f of intake.facts) statement("fact",f,f.display ?? f.text);
  for (const g of intake.goals) statement("goal",g,g.text);
  for (const d of intake.deadlines) statement("deadline",d,d.text);
  for (const f of intake.conflicts) statement("conflict",f,f.description);
  for (const m of found) {
    if (!documents.some(d => d.id === m.documentId && d.ragStatus === "READY" && d.extractionRevision === m.revision)) continue;
    const id="entity:"+m.entity.id;node(id,"mention",m.entity.canonicalName);edge(m.documentId,id,"mentions");
    sources.push({nodeId:id,documentId:m.documentId,page:m.page ?? undefined,quote:m.quote,extractionRevision:m.revision,chunkIds:[m.chunkId]});
  }
  for(const e of currentDocumentEdges(graph, caseId, ready)) {
    edge(e.source,e.target,String(e.attributes.kind ?? "related"));
  }
  return {nodes:[...nodes.values()],edges:[...edges.values()],sources};
}
