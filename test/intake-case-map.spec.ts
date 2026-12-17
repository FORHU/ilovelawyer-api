import { randomUUID } from "crypto";
import { expect } from "chai";
import prisma from "../src/lib/prisma";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import DocumentChunkSvc from "../src/services/document-chunk.service";
import GraphifyClient from "../src/lib/graphify-client";
import { caseIntakeMap, conversationEvidence } from "../src/services/intake-case-map.service";
import { intakeReaderEvidence } from "../src/services/intake-document-context";
import type { IntakeSource } from "../src/types/client-intake";

describe("conversation passages and case map sources", () => {
  const userId = randomUUID(), conversationId = randomUUID(), otherConversation = randomUUID();
  let workspace: ClientWorkspace, caseId: string, otherCase: string;
  const id = (name: string) => userId + "-" + name;
  const restores: (() => void)[] = [];
  function stub(target: any, key: string, method: Function) {
    const prior = target[key];
    target[key] = method;
    restores.push(() => { target[key] = prior; });
  }
  const docs = () => prisma.document.findMany({where: {userId}, select: {id:true,name:true,caseId:true,ragStatus:true,extractionRevision:true}});
  const evidence = async (text: string, attachments: string[]) => conversationEvidence(caseId, await docs(), text, attachments,
    { organizationId: workspace.id, userId, conversationId });

  before(async () => {
    await prisma.user.create({data: {id: userId, username: id("user"), email: id("user")+"@example.com"}});
    workspace = await ClientCaseSvc.workspaceFor(userId, "Evidence reader");
    const create = (name: string) => prisma.case.create({data: {userId, organizationId:workspace.id, caseName:name}});
    caseId = (await create("Evidence")).id;
    otherCase = (await create("Separate")).id;
    await prisma.clientConversation.createMany({ data: [conversationId, otherConversation].map(c => ({id:c,userId,organizationId:workspace.id})) });
    for (const name of ["long","second","draft","foreign-draft","foreign-case","archived"]) {
      await prisma.document.create({data: {id:id(name), userId, organizationId:workspace.id, name:name+".pdf",
        caseId: name.includes("draft") ? null : name==="foreign-case" ? otherCase : caseId, ragStatus:"READY", extractionRevision:"v2",
        status:name==="archived" ? "ARCHIVED" : "ACTIVE" }});
      if (name.includes("draft")) await prisma.clientConversationUpload.create({ data: {key:randomUUID(),documentId:id(name),
        conversationId:name==="draft" ? conversationId : otherConversation} });
    }
    await prisma.caseDocumentChunk.createMany({data: Array.from({length:150},(_,i)=>({
      id:id("long"+String(i).padStart(3,"0")),caseDocumentId:id("long"),chunkIndex:i,pageNumber:i+1,charCount:100,
      chunkText:i===149 ? "standard text ".repeat(220)+"The retainage clause expires on 1 June. Seo signed it." : "Standard contract text.",
    }))});
    for (const name of ["draft","foreign-draft","foreign-case","archived","second"]) await prisma.caseDocumentChunk.create({data:{
      id:id("chunk-"+name),caseDocumentId:id(name),chunkIndex:0,pageNumber:1,charCount:50,chunkText:"The retainage clause from "+name+"!",
    }});
  });
  afterEach(() => { for (const restore of restores.splice(0).reverse()) restore(); });
  after(async () => {
    await prisma.document.deleteMany({where:{userId}});
    await prisma.clientConversation.deleteMany({where:{userId}});
    await prisma.case.deleteMany({where:{userId}});
    await prisma.organizationMember.deleteMany({where:{userId}});
    await prisma.organization.deleteMany({where:{createdById:userId}});
    await prisma.user.deleteMany({where:{id:userId}});
  });
  it("finds a last-page clause beyond 128 chunks with opening-only, disabled or failed vector retrieval", async () => {
    stub(require("../src/lib/graphify-client"),"graphifyEnabled",()=>false);
    for (const mode of ["opening","disabled","failed"]) {
      const rank = async () => {
        if (mode==="failed") throw new Error("Vector index unavailable");
        return {caseDocumentIds:[id("long")],caseDocumentChunkIds:mode==="opening" ? [id("long000"),id("chunk-foreign-case")] : []};
      };
      stub(DocumentChunkSvc,"relevantChunksForCase",rank);
      stub(DocumentChunkSvc,"relevantChunksForDocument",rank);
      const result = await evidence("retainage expires", [id("foreign-case"),id("foreign-draft"),id("archived"),id("long")]);
      expect(result).to.include("retainage clause expires on 1 June").and.include('"page":150').and.include("from draft!");
      const cited = result.split("\n").map(line => JSON.parse(line)).find(p => p.page === 150);
      expect(cited).to.include({ documentId: id("long"), extractionRevision: "v2" });
      expect(cited.chunkIds).to.deep.equal([id("long149")]);
      expect(result).not.to.include("foreign-case").and.not.to.include("foreign-draft").and.not.to.include("archived");
    }
  });
  it("drops a passage that changed revision during retrieval", async () => {
    stub(require("../src/lib/graphify-client"),"graphifyEnabled",()=>false);
    stub(DocumentChunkSvc,"relevantChunksForCase",async () => {
      await prisma.document.update({ where:{id:id("second")},data:{extractionRevision:"v3"} });
      return {caseDocumentIds:[id("second")],caseDocumentChunkIds:[id("chunk-second")]};
    });
    stub(DocumentChunkSvc,"relevantChunksForDocument",async () => ({caseDocumentIds:[],caseDocumentChunkIds:[]}));
    try { expect(await evidence("retainage", [])).not.to.include("from second!"); }
    finally { await prisma.document.update({where:{id:id("second")},data:{extractionRevision:"v2"}}); }
  });
  it("gives the background reader a verified graph quote beyond the sampled prefix of the same chunk", async () => {
    stub(require("../src/lib/graphify-client"), "graphifyEnabled", () => true);
    stub(GraphifyClient, "caseGraph", async () => ({ attributes: { caseId }, nodes: [], edges: [] }));
    stub(GraphifyClient, "evidenceMentions", async () => ({ caseId, mentions: [{ documentId: id("long"), chunkIndex: 149,
      revision: "v2", page: 2, quote: "Seo signed it.", entity: { id: "seo", type: "PERSON", canonicalName: "Seo" } }] }));
    const reader = await intakeReaderEvidence(caseId, (await docs()).filter(d => d.id === id("long")));
    const cited = reader.documents[0]!.passages.find(p => p.text.includes("Seo signed it."));
    expect(cited).to.exist;
    expect(cited).to.deep.include({ pageNumber: 150, chunkIds: [id("long149")] });
  });
  it("links only verified graph quotes and current case sources, losing deleted and assistant-only assertions", async () => {
    const userMsg = id("user-message"), assistantMsg = id("assistant-message");
    await prisma.intakeMessage.createMany({data: [
      {id:userMsg,userId,caseId,role:"user",content:"I want a refund."},{id:assistantMsg,caseId,role:"assistant",content:"A hypothetical."},
    ]});
    const intake = await ClientIntakeSvc.get(workspace,caseId);
    const source = (kind:"CLIENT"|"DOCUMENT", ref:string, page:number|null=null): IntakeSource => (
      {kind,messageId:kind==="CLIENT"?ref:null,documentId:kind==="DOCUMENT"?ref:null,documentName:null,page});
    intake.facts = [
      {id:"refund",text:"I want a refund.",sources:[source("CLIENT",userMsg)]},
      {id:"clause",text:"Seo signed it.",sources:[{...source("DOCUMENT",id("long"),150), extractionRevision:"v2", chunkIds:[id("long149")], quote:"Seo signed it."}]},
      {id:"unsupported",text:"Unverified legacy claim",sources:[source("DOCUMENT",id("long"),99)]},
      {id:"removed",text:"Archived excerpt",sources:[source("DOCUMENT",id("archived"))]},
      {id:"draft",text:"Unfiled excerpt",sources:[source("DOCUMENT",id("draft"))]},
      {id:"assistant",text:"Assistant interpretation",sources:[source("CLIENT",assistantMsg)]},
    ];
    stub(ClientIntakeSvc,"get",async () => intake);
    stub(require("../src/lib/graphify-client"),"graphifyEnabled",()=>true);
    const mention = {documentId:id("long"),chunkIndex:149,page:2,revision:"v2",quote:"Seo signed it.",
      entity:{id:"seo",type:"PERSON",canonicalName:"Seo"}};
    stub(GraphifyClient,"evidenceMentions",async () => ({caseId,mentions:[mention,
      {...mention,revision:"v1",entity:{...mention.entity,id:"stale"}},
      {...mention,quote:"Incorrect paraphrase",entity:{...mention.entity,id:"misquoted"}},
      {...mention,documentId:id("foreign-case"),entity:{...mention.entity,id:"other-case"}}]}));
    stub(GraphifyClient,"caseGraph",async () => ({attributes:{caseId},nodes:[
      {key:id("long"),attributes:{extractionRevision:"v2"}},{key:id("second"),attributes:{extractionRevision:"v1"}},
    ],edges:[{source:id("long"),target:id("second"),attributes:{kind:"STALE_LINK"}}]}));
    const map = await caseIntakeMap(workspace,caseId);
    expect(map.sources).to.deep.include({nodeId:"entity:seo",documentId:id("long"),page:150,quote:"Seo signed it.",extractionRevision:"v2",chunkIds:[id("long149")]});
    expect(map.sources).to.deep.include({nodeId:"fact:refund",messageId:userMsg});
    expect(map.sources).to.deep.include({nodeId:"fact:clause",documentId:id("long"),page:150,quote:"Seo signed it.",extractionRevision:"v2",chunkIds:[id("long149")]});
    expect(map.edges).to.deep.include({from:"fact:refund",to:"message:"+userMsg,label:"source"});
    for (const excluded of ["Assistant interpretation","Archived excerpt","Unfiled excerpt","Unverified legacy claim","misquoted","other-case","STALE_LINK","entity:stale"]) {
      expect(JSON.stringify(map)).not.to.include(excluded);
    }
  });
});
