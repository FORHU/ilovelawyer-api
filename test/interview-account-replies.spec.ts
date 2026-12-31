/** The Interview always answers, shows its owner what was not added to the case, and gives the
 * client's words back when a turn fails (#908). Runs on a real database: what is and isn't on the
 * case is the point. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import logger from "../src/utils/logger";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ConsentSvc from "../src/services/consent.service";
import IntakeChatSvc from "../src/services/intake-chat.service";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import IntakeChatGenerationQueue, { type IntakeChatGenerationJob } from "../src/queues/intake-chat-generation.queue";
import * as socket from "../src/lib/socket";

const model = require("../src/utils/chatWonder");

describe("Interview replies that are not added to the case (#908)", () => {
  let scope: { workspace: ClientWorkspace; userId: string }, caseId: string, job: IntakeChatGenerationJob;
  let connection: string, destination: string, passages: "all" | string[], reply: string, rewritten: string;
  let first: () => Promise<string> | string, firstCalls: number, verdict: "keep" | "rewrite";
  let events: { userId: string; event: string; payload: any }[], logs: { message: string; meta: any }[];
  const restore: (() => void)[] = [];
  function stub(target: any, key: string, fn: Function) {
    const previous = target[key];
    target[key] = fn;
    restore.push(() => { target[key] = previous; });
  }
  async function client(name: string) {
    const userId = randomUUID();
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.invalid`, username: userId, tenant: { connect: { code: "UK" } } } });
    return { userId, workspace: await ClientCaseSvc.workspaceFor(userId, name) };
  }
  const owners: string[] = [];
  beforeEach(async () => {
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    scope = await client("Client");
    owners.push(scope.userId);
    caseId = (await prisma.case.create({ data: { userId: scope.userId, organizationId: scope.workspace.id, caseName: "Delivery", caseAreas: [] } })).id;
    connection = "general"; destination = "general"; passages = "all"; reply = "Courts are open on weekdays."; rewritten = "";
    first = () => JSON.stringify({ connection, reply });
    firstCalls = 0; events = []; logs = []; verdict = "keep";
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(ConsentSvc, "mayRunAi", async () => true);
    stub(IntakeChatGenerationQueue, "enqueue", (j: IntakeChatGenerationJob) => { job = j; });
    stub(socket, "emitToUser", (userId: string, event: string, payload: unknown) => { events.push({ userId, event, payload }); });
    for (const level of ["warn", "info"]) stub(logger, level, (message: string, meta: unknown) => { logs.push({ message, meta }); return logger; });
    stub(model, "getChatWonderSessionId", async () => "controlled");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.startsWith("[intake conversation]")) {
        const turn = JSON.parse(prompt.slice("[intake conversation] ".length));
        if (turn.task === "answer") return { response: JSON.stringify({ reply: rewritten, suggestions: [] }) };
        firstCalls++;
        return { response: await first() };
      }
      const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if ("proposedSentences" in input) {
        return { response: JSON.stringify({ requestQuote: null, sentences: [] }) };
      }
      return { response: JSON.stringify({ reply: verdict, draft: "keep", suggestions: [], missingEdits: [], correctionRequested: false,
        filing: { destination, evidence: input.clientMessage, duration: "turn", passages, documentIds: [] } }) };
    });
  });
  afterEach(async () => {
    for (const undo of restore.splice(0)) undo();
    for (const userId of owners.splice(0)) {
      await prisma.clientConversation.deleteMany({ where: { userId } });
      await prisma.case.deleteMany({ where: { userId } });
      await prisma.organizationMember.deleteMany({ where: { userId } });
      await prisma.organization.deleteMany({ where: { createdById: userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
  });
  async function ask(text: string) {
    const { messageId } = await IntakeChatSvc.enqueueIntakeGeneration(scope.workspace, scope.userId, caseId, text);
    await IntakeChatSvc.processIntakeGenerationJob(job);
    return messageId;
  }
  const read = async (account = true) => (await ClientCaseSvc.listMessages(scope.workspace, scope.userId, caseId, account)) as
    Omit<Awaited<ReturnType<typeof ClientCaseSvc.listMessages>>, "accountMessages"> & { accountMessages?: any[] };
  const last = (event: string) => events.filter(e => e.event === event).at(-1);

  it("returns a general question and its reply to their owner, and leaves the case without them", async () => {
    const id = await ask("When is the court open? My code is MAPLE-11.");
    const { messages, accountMessages } = await read();
    expect(messages).to.deep.equal([]);
    expect(accountMessages!.map(m => [m.role, m.text])).to.deep.equal([["user", "When is the court open? My code is MAPLE-11."], ["assistant", reply]]);
    expect(accountMessages![0].id).to.equal(id);
    expect(accountMessages![1].replyToId).to.equal(id);
    // Everything a lawyer's view or the summary is built from reads the case's own rows.
    expect(await IntakeChatRepo.listByCase(caseId)).to.deep.equal([]);
    expect(await prisma.intakeMessage.count({ where: { caseId } })).to.equal(0);
  });

  it("only adds them when asked to", async () => {
    await ask("When is the court open? My code is MAPLE-11.");
    const plain = await read(false);
    expect(plain).to.have.keys(["replying", "messages"]);
    expect(JSON.stringify(plain)).not.to.include("MAPLE-11");
  });

  it("never returns them to another account", async () => {
    await ask("When is the court open? My code is MAPLE-11.");
    const other = await client("Other");
    owners.push(other.userId);
    const refused = await ClientCaseSvc.listMessages(other.workspace, other.userId, caseId, true).then(() => null, (e: any) => e.statusCode);
    expect(refused).to.equal(404);
    const { unfiledCaseMessages } = await import("../src/services/client-conversation.service");
    expect(await unfiledCaseMessages(other, caseId)).to.deep.equal([]);
    expect(await unfiledCaseMessages({ ...scope, userId: other.userId }, caseId)).to.deep.equal([]);
  });

  it("does not repeat a turn that is on the case, or bring back one the client deleted", async () => {
    connection = destination = "current";
    const id = await ask("My parcel was left in the rain.");
    const before = await read();
    expect(before.messages.map(m => m.role)).to.deep.equal(["user", "ai"]);
    expect(before.accountMessages).to.deep.equal([]);
    await IntakeChatRepo.deleteTurn(id, caseId);
    expect(await read()).to.deep.include({ messages: [], accountMessages: [] });
  });

  it("returns the reply to a message that was only partly added", async () => {
    connection = destination = "current";
    passages = ["My parcel was left in the rain."];
    const id = await ask("My parcel was left in the rain. My code is MAPLE-12.");
    const { messages, accountMessages } = await read();
    expect(messages.map(m => m.text)).to.deep.equal(["My parcel was left in the rain."]);
    expect(accountMessages!.map(m => [m.role, m.replyToId, m.text])).to.deep.equal([["assistant", id, reply]]);
    await IntakeChatRepo.deleteTurn(id, caseId);
    expect((await read()).accountMessages).to.deep.equal([]);
  });

  it("answers with the fallback when the first answer is unreadable twice, and files nothing on a guess", async () => {
    first = () => "I'm sorry, I can't give legal advice.";
    destination = "current";
    await ask("Do I have a case? My code is MAPLE-13.");
    expect(firstCalls).to.equal(2);
    expect(last("chat:error")).to.equal(undefined);
    const { messages, accountMessages } = await read();
    expect(messages).to.deep.equal([]);
    expect(accountMessages!.at(-1)).to.include({ role: "assistant", replyNeedsRetry: true, replyUnavailable: true,
      text: "Your message has been recorded." });
    expect(logs.find(l => l.message === "Client conversation: reply unavailable")?.meta).to.include({ firstAnswer: "unreadable" });
    expect(JSON.stringify(logs)).not.to.include("MAPLE-13");
  });

  it("shows only the recorded note after a message on the case when no reply could be written, and keeps it off the case (#926)", async () => {
    connection = destination = "current";
    verdict = "rewrite";
    const id = await ask("My parcel was left in the rain.");
    expect(last("chat:error")).to.equal(undefined);
    const { messages } = await read();
    expect(messages.map(m => [m.role, m.text, m.replyUnavailable])).to.deep.equal([
      ["user", "My parcel was left in the rain.", false], ["ai", "Your message has been recorded.", true]]);
    expect(last("chat:done")?.payload.assistantMessageId).to.equal(messages[1].id);
    expect((await prisma.intakeMessage.findMany({ where: { caseId } })).map(m => [m.id, m.role])).to.deep.equal([[id, "user"]]);
  });

  it("answers once more when the case changed while the reply was written", async () => {
    connection = destination = "current";
    first = async () => {
      if (firstCalls === 1) await prisma.case.update({ where: { id: caseId }, data: { caseName: "Renamed", updatedAt: new Date(Date.now() + 5000) } });
      return JSON.stringify({ connection, reply });
    };
    await ask("My parcel was left in the rain.");
    expect(firstCalls).to.equal(2);
    expect((await read()).messages.map(m => m.text)).to.deep.equal(["My parcel was left in the rain.", reply]);
    expect(last("chat:error")).to.equal(undefined);
  });

  it("gives up after the second change, and gives the words back to their owner only", async () => {
    connection = destination = "current";
    let at = Date.now();
    first = async () => {
      await prisma.case.update({ where: { id: caseId }, data: { updatedAt: new Date((at += 5000)) } });
      return JSON.stringify({ connection, reply });
    };
    const id = await ask("My parcel was left in the rain. My code is MAPLE-14.");
    expect(firstCalls).to.equal(2);
    expect(last("chat:error")).to.deep.equal({ userId: scope.userId, event: "chat:error", payload: { caseId, messageId: id,
      message: "Couldn't finish this turn. Please try again.", text: "My parcel was left in the rain. My code is MAPLE-14." } });
    const { messages, accountMessages } = await read();
    expect(messages.map(m => [m.text, m.replyStatus])).to.deep.equal([["", "FAILED"]]);
    expect(accountMessages).to.deep.equal([]);
    expect(logs.find(l => l.message === "Intake interview turn failed")?.meta).to.deep.equal({ caseId, messageId: id, step: "save", error: "Error", code: "CONVERSATION_CHANGED" });
  });

  it("does not answer again after Stop", async () => {
    connection = destination = "current";
    first = async () => {
      await prisma.case.update({ where: { id: caseId }, data: { updatedAt: new Date(Date.now() + 5000) } });
      await IntakeChatSvc.cancelIntakeGeneration(scope.workspace, scope.userId, caseId, job.jobId);
      return JSON.stringify({ connection, reply });
    };
    await ask("My parcel was left in the rain.");
    expect(firstCalls).to.equal(1);
    expect((await read()).messages.map(m => m.replyStatus)).to.deep.equal(["CANCELLED"]);
    expect(last("chat:error")).to.equal(undefined);
  });

  it("logs the step of a provider failure without the provider's message", async () => {
    first = () => { throw new Error("upstream rejected: my code is MAPLE-15"); };
    await ask("When is the court open? My code is MAPLE-15.");
    expect(logs.find(l => l.message === "Intake interview turn failed")?.meta).to.include({ step: "answer", error: "Error" });
    expect(JSON.stringify(logs)).not.to.include("MAPLE-15");
  });
});
