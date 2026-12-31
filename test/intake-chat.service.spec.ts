import { expect } from "chai";
import IntakeChatSvc from "../src/services/intake-chat.service";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import ClientCaseSvc from "../src/services/client-case.service";
import ConsentSvc from "../src/services/consent.service";
import type { IntakeChatGenerationJob } from "../src/queues/intake-chat-generation.queue";

const conversation = require("../src/services/client-conversation.service");
const speech = require("../src/services/transcription.service");
const polly = require("../src/utils/polly");
const s3 = require("../src/utils/s3");
const socket = require("../src/lib/socket");

describe("legacy Interview job delivery", () => {
  const job: IntakeChatGenerationJob = { jobId: "msg-1", caseId: "case-1", userId: "u1", tenantCode: "UK", sessionId: "s1",
    userInput: "I was dismissed.", documentIds: ["doc-1"] };
  const key = "voice-messages/case-1/file.webm";
  const restorations: (() => void)[] = [];
  let events: { event: string; payload: any }[], calls: any[], audio: string[][], refunds: string[], status: string, privateTurn: boolean;
  function stub(obj: any, field: string, fn: Function) {
    const saved = obj[field]; obj[field] = fn; restorations.push(() => { obj[field] = saved; });
  }
  beforeEach(() => {
    events = []; calls = []; audio = []; refunds = []; status = "PENDING"; privateTurn = false;
    stub(ConsentSvc, "mayRunAi", async () => true);
    stub(ClientCaseSvc, "workspaceFor", async () => ({ id: "org", tenantCode: "UK" }));
    stub(IntakeChatRepo, "findReplyState", async () => ({ id: job.jobId, userId: job.userId, caseId: job.caseId, role: "user", replyStatus: status }));
    stub(IntakeChatRepo, "endPendingTurn", async (_id: string, _case: string, result: string) => {
      if (status !== "PENDING") return false;
      refunds.push(result); status = result; return true;
    });
    stub(conversation, "openConversation", async () => ({ id: "account-thread" }));
    stub(conversation, "sendConversationTurn", async (...args: any[]) => {
      calls.push(args);
      const reply = { id: "reply", role: "assistant", replyToId: job.jobId, text: "Reviewed reply" };
      status = "DONE";
      return { id: "account-thread", messages: privateTurn ? [] : [reply], accountMessages: privateTurn ? [reply] : [] };
    });
    stub(socket, "emitToUser", (_u: string, event: string, payload: any) => events.push({ event, payload }));
    stub(speech, "transcribeS3Media", async (_key: string, _name: string, options: unknown) => {
      expect(options).to.deep.equal({ speakerLabels: false }); return "Spoken account.";
    });
    stub(polly, "synthesizeSpeechToBuffer", async (text: string) => {
      expect(text).to.equal("Reviewed reply"); return Buffer.from("speech");
    });
    stub(s3, "uploadToS3", async () => {});
    stub(IntakeChatRepo, "setReplyAudio", async (id: string, stored: string) => { audio.push([id, stored]); });
  });
  afterEach(() => restorations.splice(0).reverse().forEach(undo => undo()));

  it("passes the typed account and selected documents to the shared writer, publishing its approved result", async () => {
    await IntakeChatSvc.processIntakeGenerationJob(job);
    expect(calls).to.have.length(1);
    const { onStep, ...options } = calls[0][4];
    expect(onStep).to.be.a("function");
    expect([...calls[0].slice(1, 4), options]).to.deep.equal(["account-thread", { id: job.jobId, text: job.userInput, documentIds: job.documentIds },
      job.caseId, { reservation: { caseId: job.caseId, audioKey: undefined } }]);
    expect(events.map(e => e.event)).to.deep.equal(["chat:started", "chat:done"]);
    expect(events[1].payload.assistantMessageId).to.equal("reply");
    expect(audio).to.be.empty;
    expect(refunds).to.be.empty;
  });
  it("transcribes voice before review and publishes approved speech before announcing completion", async () => {
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: key });
    expect(calls[0][2].text).to.equal("Spoken account.");
    expect(calls[0][4].reservation.audioKey).to.equal(key);
    expect(audio).to.deep.equal([["reply", "voice-messages/case-1/reply-reply.mp3"]]);
    expect(events.map(e => e.event)).to.deep.equal(["chat:started", "chat:voice-transcribed", "chat:done"]);
  });
  it("returns the private answer to the account owner without writing a case audio reply or announcing matching", async () => {
    privateTurn = true;
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: key });
    const done = events.at(-1)!;
    expect(done.event).to.equal("chat:done");
    expect(done.payload.accountMessages.map((m: any) => m.id)).to.deep.equal(["reply"]);
    expect(audio).to.be.empty;
    expect(events.map(e => e.event)).not.to.include("intake:case-ready").and.not.to.include("intake:lawyer-matches");
  });
  it("refunds failed transcription exactly once across worker redelivery", async () => {
    stub(speech, "transcribeS3Media", async () => { throw Error("Unusable recording"); });
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: key });
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: key });
    expect(calls).to.be.empty;
    expect(refunds).to.deep.equal(["FAILED"]);
    expect(events.map(e => e.event)).to.deep.equal(["chat:started", "chat:error"]);
  });
  it("leaves the reviewed text available after synthesis fails", async () => {
    stub(polly, "synthesizeSpeechToBuffer", async () => { throw Error("Voice unavailable"); });
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: key });
    expect(audio).to.be.empty;
    expect(refunds).to.be.empty;
    expect(events.at(-1)?.event).to.equal("chat:done");
  });
  it("ignores stopped work, rejects another case's recording, and refunds withdrawn consent once", async () => {
    status = "CANCELLED";
    await IntakeChatSvc.processIntakeGenerationJob(job);
    expect(events).to.be.empty;
    status = "PENDING";
    await IntakeChatSvc.processIntakeGenerationJob({ ...job, audioS3Key: "voice-messages/case-2/other.webm" });
    expect(refunds).to.deep.equal(["FAILED"]);
    stub(ConsentSvc, "mayRunAi", async () => false);
    status = "PENDING";
    await IntakeChatSvc.processIntakeGenerationJob(job);
    await IntakeChatSvc.processIntakeGenerationJob(job);
    expect(calls).to.be.empty;
    expect(refunds).to.deep.equal(["FAILED", "FAILED"]);
    expect(events.filter(e => e.event === "chat:error")).to.have.length(2);
  });
});
