/** B6: lawyers' comments on a client's documents and the client's replies. No live Postgres: prisma's
 * documentComment and document, the engaged-request guard and the case check are stubbed. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientRequestLawyerSvc, { type LawyerContext } from "../src/services/client-request-lawyer.service";
import DocumentCommentSvc, { DOCUMENT_COMMENT_EVENT } from "../src/services/document-comment.service";
import { openField } from "../src/utils/field-crypto";

const socket = require("../src/lib/socket");

const workspace: ClientWorkspace = { id: "org-personal", role: "OWNER", tenantCode: "UK" };
const lawyer: LawyerContext = { userId: "lawyer-1", organizationId: "firm-1", tenantCode: "UK" };

const stashed: (() => void)[] = [];
function stub(target: any, key: string, fn: unknown) {
  const saved = target[key];
  target[key] = fn;
  stashed.push(() => (target[key] = saved));
}

const LAWYER_ROW = {
  id: "c1", documentId: "d1", side: "LAWYER", parentId: null, body: "Is this the signed copy?", createdAt: new Date("2026-12-20T10:00:00Z"),
  claim: { outcome: "ENGAGED", lawyer: { name: "Daniel Okafor", username: "daniel" }, request: { status: "ENGAGED" } },
};

describe("Document comments (B6)", () => {
  let created: any[];
  let emitted: [string, string, any][];

  beforeEach(() => {
    created = [];
    emitted = [];
    stub(socket, "emitToUser", (to: string, event: string, payload: unknown) => emitted.push([to, event, payload]));
    stub(prisma.documentComment, "create", async (args: any) => {
      created.push(args.data);
      return { id: "new", documentId: args.data.documentId, side: args.data.side, parentId: args.data.parentId ?? null, body: args.data.body,
        createdAt: new Date("2026-12-21T09:00:00Z"), claim: { outcome: "ENGAGED", lawyer: { name: "Daniel Okafor", username: "daniel" }, request: { status: "ENGAGED" } } };
    });
  });
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("the lawyer's side", () => {
    let engaged: boolean;
    beforeEach(() => {
      engaged = true;
      stub(ClientRequestLawyerSvc, "engagedRequest", async (_l: LawyerContext, id: string) => {
        if (!engaged) throw Object.assign(new Error("This request isn't engaged."), { statusCode: 409 });
        return { id, caseId: "case-1", clientId: "client-1", claims: [{ id: "claim-1", lawyerId: "lawyer-1", outcome: "ENGAGED" }, { id: "claim-0", lawyerId: "other", outcome: "RELEASED" }] };
      });
      stub(prisma.document, "findFirst", async (args: any) => (args.where.id === "d1" && args.where.caseId === "case-1" && args.where.status === "ACTIVE" ? { id: "d1" } : null));
    });

    it("comments on a document of the request's case, sealed, and tells the client", async () => {
      const comment = await DocumentCommentSvc.addForLawyer(lawyer, "req-1", "d1", "  Is this the signed copy?  ");
      expect(comment).to.deep.equal({ id: "new", documentId: "d1", side: "LAWYER", author: "Daniel Okafor", body: "Is this the signed copy?", replyTo: null, createdAt: "2026-12-21T09:00:00.000Z", canReply: true });
      expect(created[0]).to.include({ documentId: "d1", caseId: "case-1", claimId: "claim-1", authorId: "lawyer-1", side: "LAWYER" });
      expect(openField(created[0].body, "DocumentComment.body")).to.equal("Is this the signed copy?");
      expect(emitted).to.deep.equal([["client-1", DOCUMENT_COMMENT_EVENT, { caseId: "case-1", requestId: "req-1", comment }]]);
    });

    it("404s a document that isn't on the case, and refuses an empty or too long comment", async () => {
      await DocumentCommentSvc.addForLawyer(lawyer, "req-1", "d9", "Hi").then(() => { throw Error("expected 404"); }, (err) => expect(err.statusCode).to.equal(404));
      for (const body of ["   ", "x".repeat(2001)]) {
        await DocumentCommentSvc.addForLawyer(lawyer, "req-1", "d1", body).then(() => { throw Error("expected 400"); }, (err) => expect(err.statusCode).to.equal(400));
      }
      expect(created).to.be.empty;
    });

    it("only while engaged, and not on KR yet", async () => {
      engaged = false;
      await DocumentCommentSvc.addForLawyer(lawyer, "req-1", "d1", "Hi").then(() => { throw Error("expected 409"); }, (err) => expect(err.statusCode).to.equal(409));
      await DocumentCommentSvc.listForLawyer({ ...lawyer, tenantCode: "KR" }, "req-1").then(() => { throw Error("expected 409"); }, (err) => expect(err.code).to.equal("DOCUMENT_COMMENTS_UNAVAILABLE"));
    });

    it("lists only this lawyer's thread on the case, oldest first", async () => {
      let where: any;
      stub(prisma.documentComment, "findMany", async (args: any) => {
        where = args.where;
        return [LAWYER_ROW, { ...LAWYER_ROW, id: "c2", side: "CLIENT", parentId: "c1", body: "Yes, signed on 3 March." }];
      });
      const list = await DocumentCommentSvc.listForLawyer(lawyer, "req-1");
      expect(where).to.deep.equal({ claimId: "claim-1", caseId: "case-1", document: { status: "ACTIVE" } });
      expect(list.map((c) => [c.id, c.side, c.author, c.replyTo])).to.deep.equal([["c1", "LAWYER", "Daniel Okafor", null], ["c2", "CLIENT", "", "c1"]]);
    });
  });

  describe("the client's side", () => {
    let parent: any;
    beforeEach(() => {
      parent = { id: "c1", claimId: "claim-1", claim: { outcome: "ENGAGED", lawyerId: "lawyer-1", request: { id: "req-1", status: "ENGAGED", clientId: "client" } } };
      stub(ClientCaseSvc, "load", async (_w: ClientWorkspace, caseId: string) => {
        if (caseId !== "case-1") throw Object.assign(new Error("Case not found"), { statusCode: 404 });
        return { id: caseId };
      });
      stub(prisma.documentComment, "findFirst", async (args: any) =>
        args.where.id === "c1" && args.where.documentId === "d1" && args.where.side === "LAWYER" ? parent : null);
    });

    it("answers a lawyer's comment in that lawyer's thread, and tells the lawyer", async () => {
      const reply = await DocumentCommentSvc.replyForClient(workspace, "client", "case-1", "d1", "c1", "Yes, signed on 3 March.");
      expect(reply).to.include({ side: "CLIENT", author: "", body: "Yes, signed on 3 March.", replyTo: "c1" });
      expect(created[0]).to.include({ documentId: "d1", caseId: "case-1", claimId: "claim-1", authorId: "client", side: "CLIENT", parentId: "c1" });
      expect(emitted[0].slice(0, 2)).to.deep.equal(["lawyer-1", DOCUMENT_COMMENT_EVENT]);
    });

    it("404s a comment that isn't a lawyer's on that document, or another client's", async () => {
      await DocumentCommentSvc.replyForClient(workspace, "client", "case-1", "d2", "c1", "Hi").then(() => { throw Error("expected 404"); }, (err) => expect(err.statusCode).to.equal(404));
      parent.claim.request.clientId = "someone-else";
      await DocumentCommentSvc.replyForClient(workspace, "client", "case-1", "d1", "c1", "Hi").then(() => { throw Error("expected 404"); }, (err) => expect(err.statusCode).to.equal(404));
      expect(created).to.be.empty;
    });

    it("can't answer once that lawyer is off the case", async () => {
      parent.claim.request.status = "CLOSED";
      await DocumentCommentSvc.replyForClient(workspace, "client", "case-1", "d1", "c1", "Hi").then(() => { throw Error("expected 409"); }, (err) => expect(err.code).to.equal("DOCUMENT_COMMENTS_CLOSED"));
    });

    it("lists every comment on the case's documents, through the route", async () => {
      stub(prisma.user, "findUnique", async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" }));
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      stub(prisma.documentComment, "findMany", async (args: any) => {
        expect(args.where).to.deep.equal({ caseId: "case-1", document: { status: "ACTIVE" } });
        return [LAWYER_ROW];
      });
      const res = await request(app).get("/api/client/cases/case-1/document-comments").set({ Authorization: `Bearer ${loginToken("client").accessToken}` });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal([{ id: "c1", documentId: "d1", side: "LAWYER", author: "Daniel Okafor", body: "Is this the signed copy?", replyTo: null, createdAt: "2026-12-20T10:00:00.000Z", canReply: true }]);
    });

    it("says which lawyer comments can still be answered: not once the lawyer is off the case, never a reply", async () => {
      const released = { ...LAWYER_ROW, id: "c3", claim: { ...LAWYER_ROW.claim, outcome: "RELEASED" } };
      const closed = { ...LAWYER_ROW, id: "c4", claim: { ...LAWYER_ROW.claim, request: { status: "CLOSED" } } };
      const reply = { ...LAWYER_ROW, id: "c5", side: "CLIENT", parentId: "c1" };
      stub(prisma.documentComment, "findMany", async () => [LAWYER_ROW, released, closed, reply]);
      const list = await DocumentCommentSvc.listForClient(workspace, "case-1");
      expect(list.map((c) => [c.id, c.canReply])).to.deep.equal([["c1", true], ["c3", false], ["c4", false], ["c5", false]]);
    });

    it("POSTs a reply through the route, and 400s one without replyTo", async () => {
      stub(prisma.user, "findUnique", async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" }));
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      const post = (body: object) => request(app).post("/api/client/cases/case-1/documents/d1/comments").set({ Authorization: `Bearer ${loginToken("client").accessToken}` }).send(body);
      expect((await post({ replyTo: "00000000-0000-4000-8000-000000000001", body: "Yes" })).status).to.equal(404);
      parent.id = "00000000-0000-4000-8000-000000000001";
      stub(prisma.documentComment, "findFirst", async () => parent);
      const res = await post({ replyTo: "00000000-0000-4000-8000-000000000001", body: "Yes" });
      expect(res.status).to.equal(201);
      expect(res.body).to.include({ side: "CLIENT", body: "Yes" });
      expect((await post({ body: "Yes" })).status).to.equal(400);
    });
  });
});
