/** The Interview's message scope (B7): what a client's message is about, the whole case, one of its
 * documents or a general question. No live Postgres: Prisma delegates, repositories and services are
 * monkeypatched on their CommonJS module objects, same idiom as test/client-message-documents.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import DocumentRepo from "../src/repositories/document.repository";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import IntakeChatGenerationQueue from "../src/queues/intake-chat-generation.queue";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import IntakeChatSvc from "../src/services/intake-chat.service";
import ConsentSvc from "../src/services/consent.service";
import { narrowingScope, scopedDocuments } from "../src/utils/message-scope";

const conversation = require("../src/services/client-conversation.service");
const socket = require("../src/lib/socket");

const workspace: ClientWorkspace = { id: "org-personal", role: "OWNER", tenantCode: "UK" };

const stashed: (() => void)[] = [];
function stub(target: any, key: string, fn: unknown) {
  const saved = target[key];
  target[key] = fn;
  stashed.push(() => (target[key] = saved));
}

describe("Interview message scope", () => {
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("scopedDocuments", () => {
    const docs = [
      { id: "d1", name: "Payslip.pdf" },
      { id: "d2", name: "Contract.pdf" },
      { id: "d3", name: "Dismissal letter.pdf" },
    ];

    it("reads every document for the whole case, or with no scope", () => {
      expect(scopedDocuments(undefined, docs, [])).to.deep.equal({ documents: docs });
      expect(scopedDocuments({ kind: "case" }, docs, [])).to.deep.equal({ documents: docs });
    });

    it("reads only the chosen document, and tells the AI which one", () => {
      const { documents, askedAbout } = scopedDocuments({ kind: "document", documentId: "d2" }, docs, []);
      expect(documents.map((d) => d.id)).to.deep.equal(["d2"]);
      expect(askedAbout).to.include('"Contract.pdf"');
    });

    it("keeps files sent with the message beside the chosen document", () => {
      const { documents } = scopedDocuments({ kind: "document", documentId: "d2" }, docs, ["d3"]);
      expect(documents.map((d) => d.id)).to.deep.equal(["d2", "d3"]);
    });

    it("reads no case documents for a general question, only files sent with it", () => {
      const general = scopedDocuments({ kind: "general" }, docs, []);
      expect(general.documents).to.be.empty;
      expect(general.askedAbout).to.include("general question");
      expect(scopedDocuments({ kind: "general" }, docs, ["d1"]).documents.map((d) => d.id)).to.deep.equal(["d1"]);
    });

    it("falls back to the whole case when the chosen document has left it", () => {
      expect(scopedDocuments({ kind: "document", documentId: "gone" }, docs, [])).to.deep.equal({ documents: docs });
    });

    it("drops a whole-case scope before it reaches the job", () => {
      expect(narrowingScope({ kind: "case" })).to.equal(undefined);
      expect(narrowingScope(undefined)).to.equal(undefined);
      expect(narrowingScope({ kind: "general" })).to.deep.equal({ kind: "general" });
    });
  });

  describe("POST /api/client/cases/:caseId/messages with a scope", () => {
    let ragStatus: string;
    let caseDocuments: string[];
    let checked: string[][];
    let enqueued: unknown[] | null;
    const send = (body: object) =>
      request(app)
        .post("/api/client/cases/case-1/messages")
        .set({ Authorization: `Bearer ${loginToken("client").accessToken}` })
        .send({ text: "What does this say about notice?", ...body });

    beforeEach(() => {
      ragStatus = "READY";
      caseDocuments = ["d1", "d2"];
      checked = [];
      enqueued = null;
      stub(prisma.user, "findUnique", async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" }));
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      stub(ConsentSvc, "assertAllowed", async () => undefined);
      stub(ConsentSvc, "assertMayRunAi", async () => undefined);
      stub(ClientCaseRepo, "findById", async (id: string) => (id === "case-1" ? { id: "case-1", caseName: "Fired by my boss" } : null));
      stub(DocumentRepo, "findManyForCase", async (ids: string[]) => {
        checked.push(ids);
        return ids.filter((id) => caseDocuments.includes(id)).map((id) => ({ id, name: `${id}.pdf`, ragStatus }));
      });
      stub(IntakeChatSvc, "enqueueIntakeGeneration", async (...args: unknown[]) => {
        enqueued = args;
        return { messageId: "m9", sessionId: "s", replyStatus: "PENDING" };
      });
    });

    it("sends a document scope on, after checking the document is the case's and ready", async () => {
      const res = await send({ scope: { kind: "document", documentId: "d2" } });
      expect(res.status).to.equal(202);
      expect(checked).to.deep.equal([["d2"]]);
      expect(enqueued?.[4]).to.equal(undefined);
      expect(enqueued?.[6]).to.deep.equal({ kind: "document", documentId: "d2" });
    });

    it("checks a scoped document and the files sent with it together", async () => {
      const res = await send({ documentIds: ["d1"], scope: { kind: "document", documentId: "d2" } });
      expect(res.status).to.equal(202);
      expect(checked).to.deep.equal([["d1", "d2"]]);
      expect(enqueued?.[4]).to.deep.equal(["d1"]);
    });

    it("sends a general question's scope on", async () => {
      const res = await send({ scope: { kind: "general" } });
      expect(res.status).to.equal(202);
      expect(checked).to.be.empty;
      expect(enqueued?.[6]).to.deep.equal({ kind: "general" });
    });

    it("treats the whole case as no scope", async () => {
      expect((await send({ scope: { kind: "case" } })).status).to.equal(202);
      expect(enqueued?.[6]).to.equal(undefined);
      expect((await send({})).status).to.equal(202);
      expect(enqueued?.[6]).to.equal(undefined);
    });

    it("404s a document that isn't in the case", async () => {
      caseDocuments = ["d1"];
      const res = await send({ scope: { kind: "document", documentId: "d2" } });
      expect(res.status).to.equal(404);
      expect(enqueued).to.equal(null);
    });

    it("refuses a document still being read with 409 DOCUMENTS_NOT_READY, as the app already handles", async () => {
      ragStatus = "PENDING";
      const res = await send({ scope: { kind: "document", documentId: "d2" } });
      expect(res.status).to.equal(409);
      expect(res.body.code).to.equal("DOCUMENTS_NOT_READY");
      expect(enqueued).to.equal(null);
    });

    for (const [why, scope] of [
      ["an unknown kind", { kind: "lawyer" }],
      ["a document scope with no document", { kind: "document" }],
      ["a document id on a general question", { kind: "general", documentId: "d1" }],
      ["no kind", { documentId: "d1" }],
    ] as const) {
      it(`400s ${why}`, async () => {
        expect((await send({ scope })).status).to.equal(400);
        expect(enqueued).to.equal(null);
      });
    }
  });

  describe("the Interview job", () => {
    it("puts a narrowing scope on the queued job, and leaves a whole-case one off", async () => {
      const jobs: any[] = [];
      stub(IntakeChatRepo, "createUserMessageIfNoPendingTurn", async () => ({ id: "m1" }));
      stub(IntakeChatGenerationQueue, "enqueue", (job: unknown) => jobs.push(job));
      await IntakeChatSvc.enqueueIntakeGeneration(workspace, "u1", "case-1", "Hi", undefined, undefined, { kind: "document", documentId: "d2" });
      await IntakeChatSvc.enqueueIntakeGeneration(workspace, "u1", "case-1", "Hi", undefined, undefined, { kind: "case" });
      expect(jobs[0].scope).to.deep.equal({ kind: "document", documentId: "d2" });
      expect(jobs[1]).to.not.have.property("scope");
    });

    it("hands the job's scope to the conversation writer with the message", async () => {
      const inputs: any[] = [];
      stub(ConsentSvc, "mayRunAi", async () => true);
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      stub(IntakeChatRepo, "findReplyState", async () => ({ id: "m1", userId: "u1", caseId: "case-1", role: "user", replyStatus: "PENDING" }));
      stub(IntakeChatRepo, "endPendingTurn", async () => false);
      stub(conversation, "openConversation", async () => ({ id: "thread" }));
      stub(conversation, "sendConversationTurn", async (_scope: unknown, _id: string, input: unknown) => {
        inputs.push(input);
        return { id: "thread", messages: [{ id: "reply", role: "assistant", replyToId: "m1", text: "From your contract…" }], accountMessages: [] };
      });
      stub(socket, "emitToUser", () => {});
      await IntakeChatSvc.processIntakeGenerationJob({ jobId: "m1", caseId: "case-1", userId: "u1", tenantCode: "UK", sessionId: "s1",
        userInput: "What does it say about notice?", scope: { kind: "document", documentId: "d2" } });
      expect(inputs).to.deep.equal([{ id: "m1", text: "What does it say about notice?", documentIds: undefined, scope: { kind: "document", documentId: "d2" } }]);
    });
  });
});
