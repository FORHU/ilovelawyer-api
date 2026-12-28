import { expect } from "chai";
import { randomUUID } from "crypto";
import express from "express";
import request from "supertest";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import errorHandler from "../src/middleware/error-handler.middleware";
import clientRoutes from "../src/routes/client.route";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientBillingSvc from "../src/services/client-billing.service";
import ClientIntakeSvc from "../src/services/client-intake.service";

const model = require("../src/utils/chatWonder");
const app = express().use(express.json()).use("/api/client", clientRoutes).use(errorHandler);
const handover = "west-shutter-handover.txt";
const extract = "The west shutter was bent at handover.";

describe("previous account attachments through the authenticated conversation routes", () => {
  let userId: string, orgId: string, chatId: string, bearer: string;
  let failFinalReview: boolean, firstIsCandidate: boolean;
  let related: string[];
  const restores: (() => void)[] = [];
  const modelReads: any[] = [];
  const base = () => "/api/client/conversations/" + chatId;
  function stub(target: any, key: string, method: Function) {
    const original = target[key]; target[key] = method; restores.push(() => { target[key] = original; });
  }
  beforeEach(async () => {
    modelReads.length = 0;
    failFinalReview = firstIsCandidate = false;
    related = [];
    userId = randomUUID(); chatId = randomUUID();
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    await prisma.user.create({ data: { id: userId, username: userId, email: userId + "@example.invalid", tenant: { connect: { code: "UK" } } } });
    await prisma.consent.createMany({ data: (["AI_PROCESSING", "SENSITIVE_INFO"] as const).map(purpose =>
      ({ userId, purpose, version: "fixture", grantedAt: new Date(), source: "settings" })) });
    orgId = (await ClientCaseSvc.workspaceFor(userId, "Attachment fixture")).id;
    bearer = "Bearer " + loginToken(userId).accessToken;
    await request(app).post("/api/client/conversations").set("Authorization", bearer).send({ id: chatId }).expect(200);
    stub(ClientBillingSvc, "pricing", async () => ({ case: { credits: 0 } }));
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(model, "getChatWonderSessionId", async () => "fixture");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.startsWith("[intake conversation] ")) {
        const data = JSON.parse(prompt.slice("[intake conversation] ".length));
        modelReads.push(data);
        const doc = data.availableDocuments[0];
        const reply = data.evidence?.includes(extract) ? extract : doc ? doc.name + " is still processing." : "No file is available.";
        return { response: JSON.stringify({ reply, relatedTurnIds: related, connection: data.hasCase ? "current" : data.latest.text ? "personal" : "unclear" }) };
      }
      const data = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if (data.final && failFinalReview) return { response: '{"reply":"rewrite","draft":"omit"}' };
      const filing = firstIsCandidate && !data.clientMessage ?
        { destination: "candidate", evidence: null, passages: "all", documentIds: data.selectedDocumentIds } :
        !data.clientMessage || data.clientMessage.includes("private") ?
        { destination: "unfiled", evidence: null, passages: [], documentIds: [] } :
        { destination: data.hasCase ? "current" : "new", evidence: data.clientMessage, passages: "all", documentIds: data.selectedDocumentIds };
      return { response: JSON.stringify({ filing: { ...filing, duration: "turn" }, reply: "keep", draft: "omit", suggestions: [] }) };
    });
  });
  afterEach(async () => {
    for (const undo of restores.splice(0).reverse()) undo();
    await prisma.clientConversation.deleteMany({ where: { userId } });
    await prisma.document.deleteMany({ where: { userId } });
    await prisma.case.deleteMany({ where: { userId } });
    await prisma.organizationMember.deleteMany({ where: { userId } });
    await prisma.organization.deleteMany({ where: { createdById: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });
  async function upload(name: string) {
    const doc = await prisma.document.create({ data: { userId, organizationId: orgId, name } });
    await prisma.clientConversationUpload.create({ data: { conversationId: chatId, documentId: doc.id, key: randomUUID() } });
    return doc.id;
  }
  async function send(text: string, documentIds: string[] = [], viewCaseId?: string) {
    return (await request(app).post(base() + "/turns").query(viewCaseId ? { viewCaseId } : {}).set("Authorization", bearer)
      .send({ id: randomUUID(), text, documentIds }).expect(200)).body;
  }
  async function reopen(caseId?: string) {
    return (await request(app).get(base()).query(caseId ? { viewCaseId: caseId } : {}).set("Authorization", bearer).expect(200)).body;
  }
  it("answers a mixed personal opening about the previous pending file and later reads its actual passage in the account", async () => {
    const documentId = await upload(handover);
    expect((await send("", [documentId])).caseId).to.equal(null);
    const account = await send("I returned the studio. Keep both accounts and show me what the handover record actually says.");
    expect(account.messages.at(-1).text).to.include(handover).and.include("processing");
    expect(account.caseId).to.be.a("string");
    expect((await reopen(account.caseId)).documents).to.be.empty;
    expect(JSON.stringify((await reopen(account.caseId)).messages)).not.to.include(handover);
    await prisma.document.update({ where: { id: documentId }, data: { ragStatus: "READY", extractionRevision: "v1" } });
    await prisma.caseDocumentChunk.create({ data: { caseDocumentId: documentId, chunkIndex: 0, pageNumber: 2, charCount: extract.length, chunkText: extract } });
    expect((await send("Now show me what the handover record actually says.")).messages.at(-1).text).to.include(extract);
    expect((await reopen()).messages.at(-1).text).to.include(extract);
    const filed = await reopen(account.caseId);
    expect(JSON.stringify(filed)).not.to.include(extract).and.not.to.include(handover);
    expect(filed.documents).to.be.empty;
  });
  it("asks which earlier upload is meant without reading either file; scoped case requests never see account-only uploads", async () => {
    const west = await upload(handover), other = await upload("east-shutter-handover.txt");
    await send("Keep these files private.", [west, other]);
    for (const documentId of [west, other]) {
      await prisma.document.update({ where: { id: documentId }, data: { ragStatus: "READY", extractionRevision: "v1" } });
      await prisma.caseDocumentChunk.create({ data: { caseDocumentId: documentId, chunkIndex: 0, pageNumber: 2, charCount: 20,
        chunkText: documentId === west ? extract : "Private account reference ORCHID-811." } });
    }
    await upload("unsent-handover.txt");
    const account = await send("Please show me what the handover record says.");
    expect(account.messages.at(-1).text).to.include(handover).and.include("east-shutter-handover.txt").and.include("?");
    expect(account.messages.at(-1).text).not.to.include("unsent").and.not.to.include(extract).and.not.to.include("ORCHID");
    expect(modelReads.filter(p => p.task === "answer").every(p => !p.evidence)).to.equal(true);
    const caseId = account.caseId;
    expect(caseId).to.be.a("string");
    modelReads.length = 0;
    const scoped = await send("Show me what the handover record says.", [], caseId);
    expect(scoped.documents).to.be.empty;
    expect(JSON.stringify(scoped)).not.to.include(extract).and.not.to.include(handover);
    expect(JSON.stringify(modelReads)).not.to.include(handover).and.not.to.include("ORCHID");
  });
  it("reports the actual pending status when the response reviewer cannot approve the prose", async () => {
    await send("", [await upload(handover)]);
    failFinalReview = true;
    const result = await send("Please show me what the handover record says.");
    expect(result.messages.at(-1).text).to.include(handover).and.include("processing");
    expect(result.messages.at(-1).text).not.to.include("verify a reply");
  });
  it("does not read an old private file merely because a new task shares a word with its title", async () => {
    await send("Keep this file private.", [await upload(handover)]);
    modelReads.length = 0;
    const account = await send("I have a studio handover tomorrow. Help me draft a note arranging a meeting.");
    expect(account.messages.at(-1).text).not.to.include(handover);
    expect(modelReads.flatMap(p => p.availableDocuments)).to.be.empty;
    expect((await reopen(account.caseId)).messages.at(-1).role).to.equal("assistant");
  });
  it("allows discussion of an identified candidate file and transfers it only on a reviewed selection", async () => {
    const doc = await upload(handover);
    firstIsCandidate = true;
    const opening = await send("", [doc]);
    related = [opening.messages[0].id];
    const account = await send("I returned the studio. Can you show what " + handover + " actually says?");
    expect(account.messages.at(-1).text).to.include(handover);
    expect((await reopen(account.caseId)).documents).to.be.empty;
    const approved = await send("Please add " + handover + " to my case.", [doc], account.caseId);
    expect(approved.documents.map((d: { id: string }) => d.id)).to.deep.equal([doc]);
  });
});
