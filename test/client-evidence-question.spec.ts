/** The AI's question about a file the client is adding (B4): the prompt and its reply, the
 * background step that asks it once a staged file is uploaded, the client's tap answer, and the
 * question on the case's documents. No live Postgres: Prisma delegates, repositories and services
 * are monkeypatched on their CommonJS module objects, same idiom as test/client-message-documents.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import ClientCaseSvc, { toDocumentDto, type ClientWorkspace } from "../src/services/client-case.service";
import ConsentSvc from "../src/services/consent.service";
import {
  fileKind,
  openEvidenceQuestion,
  sealEvidenceQuestion,
  suggestEvidenceQuestion,
} from "../src/services/evidence-question.service";
import { buildQuestionPrompt, questionFields, readQuestionReply } from "../src/utils/evidence-question-plan";

const model = require("../src/utils/chatWonder");
const s3 = require("../src/utils/s3");
const extraction = require("../src/utils/document-text-extraction");

const workspace: ClientWorkspace = { id: "org-personal", role: "OWNER", tenantCode: "UK" };
const reply = (q: object) => JSON.stringify(q);

const stashed: (() => void)[] = [];
function stub(target: any, key: string, fn: unknown) {
  const saved = target[key];
  target[key] = fn;
  stashed.push(() => (target[key] = saved));
}

describe("Evidence question (B4)", () => {
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("readQuestionReply", () => {
    it("reads the question, two or three answers and the description", () => {
      const q = readQuestionReply(
        'Sure: {"question": "Who sent you this letter?", "answers": ["My employer", "Their solicitor"], "description": "A letter ending my job."}',
        "en",
      );
      expect(q).to.deep.equal({ text: "Who sent you this letter?", answers: ["My employer", "Their solicitor"], description: "A letter ending my job." });
    });

    it("keeps three answers at most, once each, and drops ones too long", () => {
      const q = readQuestionReply(reply({ question: "When was this taken?", answers: ["Last week", "last week", "x".repeat(41), "In May", "In June", "Earlier"] }), "en");
      expect(q?.answers).to.deep.equal(["Last week", "In May", "In June"]);
    });

    it("has no question with fewer than two usable answers, no question, or one too long", () => {
      expect(readQuestionReply(reply({ question: "Who is this?", answers: ["My boss"] }), "en")).to.equal(null);
      expect(readQuestionReply(reply({ question: "", answers: ["A", "B"] }), "en")).to.equal(null);
      expect(readQuestionReply(reply({ question: "W".repeat(141), answers: ["A", "B"] }), "en")).to.equal(null);
      expect(readQuestionReply("I can't tell", "en")).to.equal(null);
      expect(readQuestionReply("{not json}", "en")).to.equal(null);
    });

    it("has no question in another language than the case's", () => {
      expect(readQuestionReply(reply({ question: "누가 보냈나요?", answers: ["회사", "변호사"] }), "en")).to.equal(null);
      expect(readQuestionReply(reply({ question: "누가 보냈나요?", answers: ["회사", "변호사"] }), "ko")?.answers).to.deep.equal(["회사", "변호사"]);
    });

    it("leaves out a description that doesn't fit", () => {
      expect(readQuestionReply(reply({ question: "Who?", answers: ["A", "B"], description: "d".repeat(201) }), "en")?.description).to.equal(null);
    });
  });

  it("asks in the case's language, from what was read, and says when nothing could be", () => {
    const prompt = buildQuestionPrompt({ name: "letter.pdf", kind: "a document", content: "Dear Sam, your job ends.", story: "I was fired.", language: "en" });
    expect(prompt).to.include("letter.pdf (a document)").and.include("Dear Sam, your job ends.").and.include("I was fired.").and.include("in English only");
    expect(buildQuestionPrompt({ name: "v.mp4", kind: "a video", content: "", story: "", language: "ko" }))
      .to.include("(nothing could be read from it)").and.include("in Korean only");
  });

  it("names the kind of file", () => {
    expect(fileKind("image/jpeg", "a.jpg")).to.equal("a photo or screenshot");
    expect(fileKind("video/mp4", "a.mp4")).to.equal("a video");
    expect(fileKind("audio/m4a", "a.m4a")).to.equal("a recording");
    expect(fileKind("message/rfc822", "a.eml")).to.equal("an email");
    expect(fileKind("application/pdf", "a.pdf")).to.equal("a document");
  });

  it("keeps a question as the app reads it, sealed and opened again", () => {
    const stored = sealEvidenceQuestion({ text: "Who?", answers: ["A", "B"], answer: "B", description: "A letter." });
    expect(openEvidenceQuestion(stored)).to.deep.equal({ text: "Who?", answers: ["A", "B"], answer: "B", description: "A letter." });
    expect(questionFields(openEvidenceQuestion(stored))).to.deep.equal({ question: { text: "Who?", answers: ["A", "B"], answer: "B" }, aiDescription: "A letter." });
    expect(questionFields(null)).to.deep.equal({ question: null, aiDescription: null });
    expect(openEvidenceQuestion('{"text": 3}')).to.equal(null);
    expect(openEvidenceQuestion(null)).to.equal(null);
  });

  describe("suggestEvidenceQuestion", () => {
    const grant = { key: "u1/pending-evidence/letter.pdf", filename: "letter.pdf", contentType: "application/pdf" };
    let claimed: boolean, consent: boolean, aiReply: string, prompts: string[], saved: any[];

    beforeEach(() => {
      claimed = true;
      consent = true;
      aiReply = reply({ question: "Who sent you this letter?", answers: ["My employer", "Their solicitor"], description: "A letter ending a job." });
      prompts = [];
      saved = [];
      stub(ConsentSvc, "mayRunAi", async () => consent);
      stub(prisma.documentUploadGrant, "updateMany", async (args: any) => {
        if ("questionStartedAt" in args.data) return { count: claimed ? 1 : 0 };
        saved.push(args);
        return { count: 1 };
      });
      stub(s3, "getObjectSize", async () => 1000);
      stub(s3, "getObjectBuffer", async () => Buffer.from("pdf"));
      stub(extraction, "extractLocalEvidenceText", async () => "Dear Sam, your employment ends on 3 May.");
      stub(IntakeChatRepo, "listByCase", async () => [{ role: "user", content: "My boss fired me." }]);
      stub(model, "getChatWonderSessionId", async () => "s");
      stub(model, "callChatWonderRest", async (prompt: string, _s: string, _g: unknown, tenant: string, opts: any) => {
        prompts.push(prompt);
        expect(tenant).to.equal("UK");
        expect(opts.usage).to.deep.equal({ feature: "clientEvidenceQuestion", userId: "u1", caseId: "case-1" });
        return { response: aiReply };
      });
    });

    it("asks once from what the file says and the story, and keeps the question on the waiting upload", async () => {
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(prompts).to.have.length(1);
      expect(prompts[0]).to.include("your employment ends on 3 May").and.include("My boss fired me.");
      expect(saved).to.have.length(1);
      expect(saved[0].where).to.include({ key: grant.key, caseId: "case-1", userId: "u1", pendingQuestion: null });
      expect(openEvidenceQuestion(saved[0].data.pendingQuestion)).to.deep.equal({
        text: "Who sent you this letter?", answers: ["My employer", "Their solicitor"], answer: null, description: "A letter ending a job.",
      });
    });

    it("doesn't ask when another run already claimed the file", async () => {
      claimed = false;
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(prompts).to.be.empty;
      expect(saved).to.be.empty;
    });

    it("doesn't ask without the client's AI consent, nor keep an answer once it is withdrawn", async () => {
      consent = false;
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(prompts).to.be.empty;
      consent = true;
      stub(model, "callChatWonderRest", async () => {
        consent = false;
        return { response: aiReply };
      });
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(saved).to.be.empty;
    });

    it("keeps nothing from an unusable reply, and never throws", async () => {
      aiReply = "Sorry, I can't help with that.";
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(saved).to.be.empty;
      stub(model, "callChatWonderRest", async () => {
        throw new Error("down");
      });
      await suggestEvidenceQuestion(workspace, "u1", "case-1", grant);
      expect(saved).to.be.empty;
    });

    it("still asks about a file nothing could be read from, by its name and the story", async () => {
      stub(s3, "getObjectSize", async () => 50 * 1024 * 1024);
      await suggestEvidenceQuestion(workspace, "u1", "case-1", { ...grant, filename: "clip.mp4", contentType: "video/mp4" });
      expect(prompts[0]).to.include("clip.mp4 (a video)").and.include("(nothing could be read from it)");
      expect(saved).to.have.length(1);
    });
  });

  describe("PUT /api/client/cases/:caseId/evidence/drafts/:draftId/answer", () => {
    let stored: string | null;
    let found: boolean;
    let writes: any[];
    const put = (body: object) =>
      request(app)
        .put("/api/client/cases/case-1/evidence/drafts/draft-1/answer")
        .set({ Authorization: `Bearer ${loginToken("client").accessToken}` })
        .send(body);

    beforeEach(() => {
      stored = sealEvidenceQuestion({ text: "Who sent it?", answers: ["My employer", "Their solicitor"], description: "A letter." });
      found = true;
      writes = [];
      stub(prisma.user, "findUnique", async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" }));
      stub(ClientCaseSvc, "workspaceFor", async () => workspace);
      stub(ConsentSvc, "assertAllowed", async () => undefined);
      stub(ClientCaseRepo, "findById", async (id: string) => (id === "case-1" ? { id: "case-1", caseName: "Fired" } : null));
      stub(prisma.documentUploadGrant, "findFirst", async (args: any) => {
        expect(args.where).to.include({ userId: "client", caseId: "case-1", evidenceDraftId: "draft-1", cancelledAt: null });
        return found ? { pendingQuestion: stored } : null;
      });
      stub(prisma.documentUploadGrant, "updateMany", async (args: any) => {
        writes.push(args);
        return { count: 1 };
      });
    });

    it("saves one of the answers offered and returns the question with it", async () => {
      const res = await put({ answer: "Their solicitor" });
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ question: { text: "Who sent it?", answers: ["My employer", "Their solicitor"], answer: "Their solicitor" }, aiDescription: "A letter." });
      expect(writes[0].where.pendingQuestion).to.equal(stored);
      expect(openEvidenceQuestion(writes[0].data.pendingQuestion)?.answer).to.equal("Their solicitor");
    });

    it("takes an answer back with null", async () => {
      stored = sealEvidenceQuestion({ text: "Who sent it?", answers: ["My employer", "Their solicitor"], answer: "My employer" });
      const res = await put({ answer: null });
      expect(res.status).to.equal(200);
      expect(res.body.question.answer).to.equal(null);
    });

    it("refuses an answer that wasn't offered", async () => {
      const res = await put({ answer: "My neighbour" });
      expect(res.status).to.equal(400);
      expect(res.body.code).to.equal("EVIDENCE_ANSWER_INVALID");
      expect(writes).to.be.empty;
    });

    it("404s a file with no question yet, or one that's gone", async () => {
      stored = null;
      expect((await put({ answer: "My employer" })).body.code).to.equal("EVIDENCE_QUESTION_UNAVAILABLE");
      found = false;
      expect((await put({ answer: "My employer" })).status).to.equal(404);
      expect(writes).to.be.empty;
    });

    it("400s a body without an answer", async () => {
      expect((await put({})).status).to.equal(400);
      expect((await put({ answer: "" })).status).to.equal(400);
    });
  });

  it("lists the question, answer included, on a case's document, and none on one without", () => {
    const base = { id: "d1", name: "letter.pdf", ragStatus: "READY" as const, fileSize: 3, createdAt: new Date() };
    const evidenceQuestion = sealEvidenceQuestion({ text: "Who sent it?", answers: ["My employer", "Their solicitor"], answer: "My employer", description: "A letter." });
    expect(toDocumentDto({ ...base, evidenceQuestion }, "UK").question).to.deep.equal({ text: "Who sent it?", answers: ["My employer", "Their solicitor"], answer: "My employer" });
    expect(toDocumentDto(base, "UK").question).to.equal(null);
  });
});

describe("Evidence question for the lawyer and the AI case reading (B4)", () => {
  it("passes on the question only once the client answered it", () => {
    const { answeredQuestion } = require("../src/services/evidence-question.service");
    expect(answeredQuestion(sealEvidenceQuestion({ text: "Who sent it?", answers: ["A", "B"], answer: "B" }))).to.deep.equal({ question: "Who sent it?", answer: "B" });
    expect(answeredQuestion(sealEvidenceQuestion({ text: "Who sent it?", answers: ["A", "B"] }))).to.equal(null);
    expect(answeredQuestion(null)).to.equal(null);
  });

  it("puts the client's answer beside the document's name in the case reading's prompt", () => {
    const { documentRemarks } = require("../src/utils/client-intake-extract");
    expect(documentRemarks({ id: "d1", name: "letter.pdf", note: "My dismissal letter.", answered: { question: "Who sent it?", answer: "My employer" } }))
      .to.equal(' (the client\'s note: My dismissal letter.) (asked "Who sent it?", the client answered: My employer)');
    expect(documentRemarks({ id: "d1", name: "letter.pdf" })).to.equal("");
  });
});
