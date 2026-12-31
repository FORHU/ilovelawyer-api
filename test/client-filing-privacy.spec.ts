import { randomUUID } from "crypto";
import { expect } from "chai";
import prisma from "../src/lib/prisma";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientBillingSvc from "../src/services/client-billing.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import { addTurnToCase, caseConversationSource, chooseConversationCase, conversationState, openConversation, sendConversationTurn, unfiledCaseMessages } from "../src/services/client-conversation.service";
import { caseFilingReviews } from "../src/services/client-filing-audit.service";
import type { ConversationFilingReview } from "../src/services/client-conversation-answer.service";

const model = require("../src/utils/chatWonder");
describe("filing privacy through account and case conversations", () => {
  let scope: { workspace: ClientWorkspace; userId: string }, id: string;
  let reply: string, decision: Partial<ConversationFilingReview>, latest: any;
  let clarify: ((input: any) => unknown) | undefined;
  let recheck: ((input: any) => unknown) | undefined, connection: string | undefined;
  const restore: Array<() => void> = [];
  function stub(owner: any, field: string, fn: Function) {
    const previous = owner[field]; owner[field] = fn; restore.push(() => { owner[field] = previous; });
  }
  beforeEach(async () => {
    const userId = randomUUID();
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    await prisma.user.create({ data: { id: userId, email: userId + "@example.invalid", username: userId, tenant: { connect: { code: "UK" } } } });
    scope = { userId, workspace: await ClientCaseSvc.workspaceFor(userId, "Filing fixture") };
    id = randomUUID();
    await openConversation(scope, id);
    reply = "I can help."; decision = {}; clarify = undefined; recheck = undefined; connection = undefined;
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(ClientBillingSvc, "pricing", async () => ({ case: { credits: 0 } }));
    stub(model, "getChatWonderSessionId", async () => "fixture");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.startsWith("[intake conversation]")) {
        latest = JSON.parse(prompt.slice("[intake conversation] ".length));
        return { response: JSON.stringify({ connection: connection ?? (latest.hasCase ? "current" : "personal"), reply, draft: reply }) };
      }
      const p = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if (p.filingClarification) return { response: JSON.stringify(clarify?.(p) ?? {}) };
      if (p.caseFilingClarification) return { response: JSON.stringify(recheck?.(p.caseFilingClarification) ?? {}) };
      return { response: JSON.stringify({ reply: "keep", draft: "keep", suggestions: [], missingEdits: [], correctionRequested: false,
        filing: { destination: latest.hasCase ? "current" : "new", evidence: p.clientMessage, duration: "turn", passages: "all",
          documentIds: p.selectedDocumentIds, ...decision } }) };
    });
  });
  afterEach(async () => {
    for (const undo of restore.splice(0)) undo();
    if (!scope) return;
    const { userId } = scope;
    await prisma.clientConversation.deleteMany({ where: { userId } });
    await prisma.document.deleteMany({ where: { userId } });
    await prisma.case.deleteMany({ where: { userId } });
    await prisma.organizationMember.deleteMany({ where: { userId } });
    await prisma.organization.deleteMany({ where: { createdById: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });
  async function attachment(name: string) {
    const d = await prisma.document.create({ data: { userId: scope.userId, organizationId: scope.workspace.id, name } });
    await prisma.clientConversationUpload.create({ data: { conversationId: id, key: randomUUID(), documentId: d.id } });
    return d.id;
  }
  async function send(text: string, documentIds: string[] = [], viewCaseId?: string) {
    const turnId = randomUUID();
    return { turnId, ...await sendConversationTurn(scope, id, { id: turnId, text, documentIds }, viewCaseId) };
  }
  it("independently clarifies an ungrounded exclusion with an approved passage before filing a personal opener", async () => {
    const event = "I delivered 24 folding chairs in Iloilo City.";
    const goal = "I want to organize what I have before any complaint.";
    const original = event + " The buyer might dispute the delivery. My cousin Gil drove me there but stayed in the van. " + goal;
    decision = { destination: "unfiled", evidence: null, passages: [goal] };
    let observed: unknown;
    clarify = input => {
      observed = input.filingClarification;
      return { filing: { destination: "new", evidence: event, passages: "all", documentIds: [], duration: "turn" } };
    };
    const saved = await send(original);
    expect(observed).to.deep.equal({ clientMessage: original });
    expect(saved.caseId).to.be.a("string");
    expect((await caseConversationSource(scope, saved.caseId!, saved.turnId)).text).to.equal(original);
  });
  it("retains a grounded exclusion and fails closed when an inconsistent filing decision remains unsupported", async () => {
    const original = "I lost my chairs. I need help organizing the receipts.";
    let calls = 0;
    clarify = () => {
      calls++;
      return { filing: { destination: "new", evidence: "I asked you to open a case.", passages: "all", documentIds: [], duration: "turn" } };
    };
    decision = { destination: "unfiled", evidence: null, passages: ["I lost my chairs."] };
    expect((await send(original)).caseId).to.equal(null);
    expect(calls).to.equal(1);
    const restriction = "We should leave this between us.";
    decision = { destination: "unfiled", evidence: restriction, passages: ["I lost my chairs."] };
    expect((await send(original + " " + restriction)).caseId).to.equal(null);
    expect(calls).to.equal(1);
    expect(await prisma.case.count({ where: { userId: scope.userId } })).to.equal(0);
  });
  it("accepts a free-form legacy Questions turn mid-plan, preserves a private reply through a retry, and rejects stale cursors", async () => {
    const adapter = (await import("../src/services/client-legacy-conversation.service")).default;
    const plans = (await import("../src/repositories/case-questions.repository")).default;
    const { caseId } = await send("Please start a case about the missing delivery.");
    await plans.claim(caseId!);
    await plans.save(caseId!, { status: "OPEN", total: 1, plan: { version: 2, questions: [{
      id: "goal", detail: "goal", question: "What outcome do you want?", why: "", chips: [], answer: null, status: "OPEN",
      followUps: {}, followUp: { question: "What should the delivery company do?", why: "", chips: [], status: "OPEN", answer: null },
    }], dropped: [] } });
    const opened = await adapter.questions(scope.workspace, scope.userId, caseId!);
    const after = opened.messages.at(-1)!.id;
    const text = "Keep this out of the file. My delivery code is FERN-281.";
    const input = { after, text };
    const first = await adapter.converse(scope.workspace, scope.userId, caseId!, input);
    const again = await adapter.converse(scope.workspace, scope.userId, caseId!, input);
    expect(first.accountMessages.map(m => m.text)).to.include(text);
    expect(again.accountMessages).to.deep.equal(first.accountMessages);
    expect(JSON.stringify((await adapter.questions(scope.workspace, scope.userId, caseId!)).messages)).not.to.include("FERN-281");
    let code: string | undefined;
    try { await adapter.converse(scope.workspace, scope.userId, caseId!, { after: randomUUID(), text: "Different" }); }
    catch (e: any) { code = e.code; }
    expect(code).to.equal("QUESTION_NOT_CURRENT");
    const answer = await adapter.answer(scope.workspace, scope.userId, caseId!, { questionId: "goal.followUp", text, via: "voice" });
    expect(answer.accountMessages.map(m => m.text)).to.include(text);
    expect(latest.earlierQuestion.id).to.equal("goal.followUp");
    const skipped = await adapter.skip(scope.workspace, scope.userId, caseId!, { questionId: "goal.followUp" });
    expect(skipped.history.some(t => t.id === "goal.followUp" && t.skipped)).to.equal(true);
    expect((await adapter.skip(scope.workspace, scope.userId, caseId!, { questionId: "goal.followUp" })).history).to.deep.equal(skipped.history);
  });
  it("rechecks personal filing when the reader quotes the request instead of its approved first-person passage", async () => {
    const observation = "I returned the hire boat with the rail straight.";
    const request = "Keep my account and compare it with the return note.";
    decision = { destination: "candidate", evidence: request, passages: [observation] };
    clarify = () => ({ filing: { destination: "new", evidence: observation, passages: "all", documentIds: [], duration: "turn" } });
    const state = await send(observation + " " + request);
    expect(state.caseId).to.be.a("string");
    const filed = await conversationState(scope, id, state.caseId!);
    expect(filed.messages.filter(m => m.role === "user").map(m => m.text)).to.deep.equal([observation]);
  });

  it("resolves disagreement about the destination from the person's original words while preserving an uncertain connection", async () => {
    const text = "I returned the project car and need to organize my handover notes.";
    decision = { destination: "candidate", evidence: text, passages: [text] };
    clarify = () => ({ filing: { destination: "candidate", evidence: text, passages: "all", documentIds: [], duration: "turn" } });
    expect((await send(text)).caseId).to.equal(null);
    const next = "This concerns my own rental. I need to keep both accounts of the handover.";
    decision = { destination: "candidate", evidence: next, passages: "all" };
    clarify = () => ({ filing: { destination: "new", evidence: "This concerns my own rental.", passages: "all", documentIds: [], duration: "turn" } });
    expect((await send(next)).caseId).to.be.a("string");
  });

  it("retains a reviewed private voice recording in account history with no case audio URL", async () => {
    const Chat = (await import("../src/services/intake-chat.service")).default;
    const queue = (await import("../src/queues/intake-chat-generation.queue")).default;
    const Consent = (await import("../src/services/consent.service")).default;
    const { caseId } = await send("Please open a case for my lost toolbox.");
    let job: any;
    stub(queue, "enqueue", (j: unknown) => { job = j; });
    stub(Consent, "mayRunAi", async () => true);
    stub(require("../src/services/transcription.service"), "transcribeS3Media", async () => "Keep this off the record. My code is LIME-82.");
    const key = "voice-messages/" + caseId + "/example.webm";
    const { messageId } = await Chat.enqueueIntakeGeneration(scope.workspace, scope.userId, caseId!, "", [], key);
    await Chat.processIntakeGenerationJob(job);
    const turn = await prisma.clientConversationTurn.findUniqueOrThrow({ where: { id: messageId } });
    expect(turn.accountAudioKey).to.equal(key);
    const message = (await conversationState(scope, id)).messages.find(m => m.id === messageId);
    expect(message && "audioUrl" in message && message.audioUrl).to.match(/^\/files\//);
    const visible = await Chat.listMessages(scope.workspace, scope.userId, caseId!);
    expect(visible.messages.every(m => m.audioUrl === null)).to.equal(true);
    expect(JSON.stringify(visible)).not.to.include("LIME-82");
  });
  it("returns a private legacy Story to its owner without opening a case and preserves a keyed retry", async () => {
    const adapter = (await import("../src/services/client-legacy-conversation.service")).default;
    const text = "Do not open a case about this lost parcel; my key is AMBER-37.";
    const key = randomUUID();
    const a = await adapter.story(scope.workspace, scope.userId, text, undefined, key);
    const b = await adapter.story(scope.workspace, scope.userId, text, undefined, key);
    expect([a.case, a.messageId, a.conversationId]).to.deep.equal([null, b.messageId, b.conversationId]);
    expect(a.accountMessages.map(m => m.text)).to.include(text);
    expect(await prisma.case.count({ where: { userId: scope.userId } })).to.equal(0);
  });
  it("keeps legacy Interview input off the case while pending and after cancellation", async () => {
    const Chat = (await import("../src/services/intake-chat.service")).default;
    const queue = (await import("../src/queues/intake-chat-generation.queue")).default;
    const { caseId } = await send("Please start a case about a missing delivery.");
    let job: any;
    stub(queue, "enqueue", (j: unknown) => { job = j; });
    const { messageId } = await Chat.enqueueIntakeGeneration(scope.workspace, scope.userId, caseId!,
      "Keep this out of the case. My key is BIRCH-28.", []);
    // Older job rows persisted the raw request while waiting for transcription or a reply.
    await prisma.intakeMessage.update({ where: { id: messageId }, data: { content: "Unreviewed legacy request BIRCH-28" } });
    const before = await Chat.listMessages(scope.workspace, scope.userId, caseId!);
    expect(JSON.stringify(before)).not.to.include("BIRCH-28");
    const source = () => caseConversationSource(scope, caseId!, messageId).then(() => "visible", (e: Error) => e.message);
    expect(await source()).to.equal("Case source not found.");
    await Chat.cancelIntakeGeneration(scope.workspace, scope.userId, caseId!, messageId);
    await Chat.processIntakeGenerationJob(job);
    const after = await Chat.listMessages(scope.workspace, scope.userId, caseId!);
    expect(JSON.stringify(after)).not.to.include("BIRCH-28");
    expect(await source()).to.equal("Case source not found.");
  });
  it("asks once more when the review of a message in an open case can't be used, and files nothing without an answer", async () => {
    const { caseId } = await send("Please start a case about my manager.");
    const text = "I saw a psychiatrist and was diagnosed with adjustment disorder.";
    let calls = 0;
    recheck = input => { calls++; return { filing: { destination: "current", evidence: input.clientMessage, passages: "all", documentIds: [], duration: "turn" } }; };
    decision = { evidence: "I was diagnosed by a psychiatrist" };
    const filed = await send(text, [], caseId!);
    expect([calls, filed.accountMessages.length]).to.deep.equal([1, 0]);
    expect((await caseConversationSource(scope, caseId!, filed.turnId)).text).to.equal(text);
    recheck = () => { calls++; return undefined; };
    const held = await send(text + " Again.", [], caseId!);
    expect(calls).to.equal(2);
    expect(held.accountMessages.map(m => m.offCaseReason)).to.deep.equal(["unsure", "unsure"]);
    // A file already on the case stays there when its message is kept off: only the words are held back.
    const certificate = await attachment("certificate.pdf");
    await prisma.document.update({ where: { id: certificate }, data: { caseId } });
    const withFile = await send("Keep this private. My diagnosis is in certificate.pdf.", [certificate], caseId!);
    expect(await prisma.intakeMessage.count({ where: { id: withFile.turnId } })).to.equal(0);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: certificate } })).caseId).to.equal(caseId);
    // The client's own refusal, or the writer reading one, is never asked about again.
    for (const refusal of ["Keep this out of the case. I moved house.", "I moved house."]) {
      if (refusal === "I moved house.") connection = "private";
      expect((await send(refusal, [], caseId!)).accountMessages[0].offCaseReason).to.equal("private");
    }
    expect(calls).to.equal(2);
  });
  it("puts a kept-off message on the case when its owner asks, with its files and without the reply", async () => {
    const { caseId } = await send("Please start a case about my loan.");
    const proof = await attachment("receipt.pdf"), gone = await attachment("old.pdf");
    const goal = "I just want my money back. Is this small claims?";
    decision = { destination: "general", evidence: null }; reply = "Small claims courts hear money claims.";
    const kept = await send(goal, [proof, gone], caseId!);
    expect(kept.accountMessages.map(m => m.offCaseReason)).to.deep.equal(["general", "general"]);
    expect(await prisma.intakeMessage.count({ where: { id: kept.turnId } })).to.equal(0);
    await prisma.document.delete({ where: { id: gone } });
    await addTurnToCase(scope, caseId!, kept.turnId);
    await addTurnToCase(scope, caseId!, kept.turnId);
    const source = await caseConversationSource(scope, caseId!, kept.turnId);
    expect([source.text, source.documentIds]).to.deep.equal([goal, [proof]]);
    expect((await prisma.document.findUniqueOrThrow({ where: { id: proof } })).caseId).to.equal(caseId);
    expect((await conversationState(scope, id, caseId!)).messages.map(m => m.text)).not.to.include(reply);
    expect((await unfiledCaseMessages(scope, caseId!)).map(m => [m.role, m.text, m.offCaseReason])).to.deep.equal([["assistant", reply, null]]);
    const other = await ClientCaseSvc.workspaceFor(scope.userId, "");
    let refused: any;
    await addTurnToCase({ workspace: other, userId: randomUUID() }, caseId!, kept.turnId).catch(e => { refused = e; });
    expect(refused?.status ?? refused?.statusCode).to.equal(404);
  });
  it("adds the rest of a partly filed message, and keeps a pause for what comes next", async () => {
    const { caseId } = await send("Please start a case about my flat.");
    const first = "The boiler broke in May.", rest = "My sister lent me a heater.";
    decision = { evidence: first, passages: [first] };
    const part = await send(first + " " + rest, [], caseId!);
    expect(part.accountMessages.map(m => [m.role, m.offCaseReason, m.leftOut])).to.deep.equal([["assistant", "partial", rest]]);
    expect((await unfiledCaseMessages(scope, caseId!)).at(-1)?.leftOut).to.equal(rest);
    expect((await caseConversationSource(scope, caseId!, part.turnId)).text).to.equal(first);
    await addTurnToCase(scope, caseId!, part.turnId);
    expect((await caseConversationSource(scope, caseId!, part.turnId)).text).to.equal(first + " " + rest);
    decision = {};
    const pause = await send("From now on keep this chat out of my case.", [], caseId!);
    await addTurnToCase(scope, caseId!, pause.turnId);
    expect((await send("My neighbour is a nurse.", [], caseId!)).accountMessages[0].offCaseReason).to.equal("private");
    await prisma.intakeMessage.delete({ where: { id: part.turnId } });
    expect((await unfiledCaseMessages(scope, caseId!)).some(m => "replyToId" in m && m.replyToId === part.turnId)).to.equal(false);
  });
  it("never asks again after a reading that limited the message, even one it can't use", async () => {
    const { caseId } = await send("Please start a case about a fight.");
    let calls = 0;
    recheck = input => { calls++; return { filing: { destination: "current", evidence: input.clientMessage, passages: "all", documentIds: [], duration: "turn" } }; };
    for (const limited of [{ duration: "pause", evidence: "listen only" }, { passages: ["The boiler broke in may."] }, { destination: "unfiled", evidence: null, passages: [] }, { duration: "pause", passages: 4 },
      { passages: "The boiler broke in May.", evidence: "The boiler broke in May.", documentIds: ["letter.pdf"] }]) {
      decision = limited as any;
      expect((await send("Just listen for now. I hit him first. The boiler broke in May.", [], caseId!)).messages.some(m => m.text.includes("hit him"))).to.equal(false);
    }
    expect(calls).to.equal(0);
    // A reading that couldn't be parsed at all says nothing about scope, so it is asked again.
    decision = { duration: "sometimes" } as any;
    expect((await send("He called me on Monday.", [], caseId!)).messages.some(m => m.text === "He called me on Monday.")).to.equal(true);
    expect(calls).to.equal(1);
  });
  it("adds an older message without ending the client's pause, and leaves the case open", async () => {
    const { caseId, turnId } = await send("Please start a case about my flat.");
    const words = "From now on keep this chat out of my case. I was diagnosed with adjustment disorder in May last year.";
    const old = await send(words, [], caseId!);
    // Both from before scopes were stored.
    await prisma.$executeRaw`UPDATE "ClientConversationTurn" SET "filingScope" = NULL WHERE id IN (${old.turnId}, ${turnId})`;
    await addTurnToCase(scope, caseId!, old.turnId);
    expect((await send("My neighbour is a nurse.", [], caseId!)).messages.some(m => m.text.includes("nurse"))).to.equal(false);
    await prisma.case.update({ where: { id: caseId! }, data: { notes: "Diagnosed with adjustment disorder in May last year." } });
    expect((await caseFilingReviews([caseId!])).get(caseId!)?.quarantine ?? false).to.equal(false);
  });
  it("adds a kept-off recording with its audio, but not while an answer is written, from another case, or once deleted", async () => {
    const { caseId } = await send("Please start a case about my flat.");
    decision = { destination: "general", evidence: null };
    const kept = await send("What is a deposit scheme?", [], caseId!);
    const audioKey = "voice-messages/" + caseId + "/a.webm";
    await prisma.clientConversationTurn.update({ where: { id: kept.turnId }, data: { accountAudioKey: audioKey } });
    const status = (to: string) => addTurnToCase(scope, to, kept.turnId).then(() => 200, e => e.status ?? e.statusCode);
    const other = await prisma.case.create({ data: { userId: scope.userId, organizationId: scope.workspace.id, caseName: "Other" } });
    expect(await status(other.id)).to.equal(404);
    const waiting = await prisma.intakeMessage.create({ data: { caseId: caseId!, userId: scope.userId, role: "user", content: "", replyStatus: "PENDING" } });
    expect(await status(caseId!)).to.equal(409);
    await prisma.intakeMessage.delete({ where: { id: waiting.id } });
    expect(await Promise.all([1, 2, 3].map(() => status(caseId!)))).to.deep.equal([200, 200, 200]);
    expect((await prisma.intakeMessage.findUniqueOrThrow({ where: { id: kept.turnId } })).audioKey).to.equal(audioKey);
    await prisma.intakeMessage.delete({ where: { id: kept.turnId } });
    expect(await status(caseId!)).to.equal(404);
  });
  it("adds a message over its route only with the client's consent, for the client who wrote it", async () => {
    const request = (await import("supertest")).default, app = (await import("../src/app")).default;
    const token = (await import("../src/utils/loginToken")).default, Consent = (await import("../src/services/consent.service")).default;
    const { caseId } = await send("Please start a case about my loan.");
    decision = { destination: "general", evidence: null };
    const kept = await send("I just want my money back.", [], caseId!);
    const add = () => request(app).post(`/api/client/cases/${caseId}/messages/${kept.turnId}/add`).set({ Authorization: `Bearer ${token(scope.userId).accessToken}` });
    const refused = await add();
    expect([refused.status, refused.body.code]).to.deep.equal([403, "CONSENT_REQUIRED"]);
    stub(Consent, "assertMayRunAi", async () => {});
    const added = await add();
    expect([added.status, added.body]).to.deep.equal([200, { messageId: kept.turnId }]);
    expect((await conversationState(scope, id, caseId!)).messages.map(m => m.id)).to.include(kept.turnId);
  });
  it("runs a queued legacy Interview under the same privacy review and completes a redelivery once", async () => {
    const Chat = (await import("../src/services/intake-chat.service")).default;
    const Consent = (await import("../src/services/consent.service")).default;
    const queue = (await import("../src/queues/intake-chat-generation.queue")).default;
    const { caseId } = await send("Please start a case about a missing delivery.");
    let job: any;
    stub(queue, "enqueue", (j: unknown) => { job = j; });
    stub(Consent, "mayRunAi", async () => true);
    const { messageId } = await Chat.enqueueIntakeGeneration(scope.workspace, scope.userId, caseId!,
      "Keep this out of the case. My key is CEDAR-81.", []);
    await Chat.processIntakeGenerationJob(job);
    await Chat.processIntakeGenerationJob(job);
    expect((await Chat.cancelIntakeGeneration(scope.workspace, scope.userId, caseId!, messageId)).replyStatus).to.equal("DONE");
    expect(JSON.stringify(await Chat.listMessages(scope.workspace, scope.userId, caseId!))).not.to.include("CEDAR-81");
    expect((await conversationState(scope, id)).messages.filter(m => m.id === messageId)).to.have.length(1);
    expect((await conversationState(scope, id)).messages.find(m => m.id === messageId)?.text).to.include("CEDAR-81");
  });
  it("honors a refusal in four language paths despite two incorrect whole-turn classifications", async () => {
    for (const text of ["Keep this out of the file. My badge is INDIGO-991.",
      "제 사건 기록에 이 내용은 넣지 마세요.", "Huwag ilagay sa kaso ang sinabi ko.",
      "Please leave this in chat. Do not open a case about my fare dispute."]) {
      expect((await send(text)).caseId).to.equal(null);
    }
    const open = await send("Please start a case for my missing instrument.");
    expect(open.caseId).to.be.a("string");
    expect(latest.history).to.be.empty;
    expect((await conversationState(scope, id)).messages).to.have.length(10);
    const filed = await openConversation(scope, randomUUID(), open.caseId!);
    expect(filed.messages).to.have.length(2);
    expect(JSON.stringify(filed)).not.to.include("INDIGO-991");
  });
  it("exposes exactly the approved passage and files only its selected attachment through a transfer", async () => {
    const { caseId } = await send("Please start a case for my remodel.");
    const receipt = await attachment("receipt.pdf"), privateFile = await attachment("journal.pdf");
    const yes = "Add receipt.pdf to my separate case.";
    const no = "Keep journal.pdf private. My locker code is PLUM-397.";
    decision = { destination: "ask", passages: [yes], documentIds: [receipt] };
    reply = "Your locker code is PLUM-397.";
    const pending = await send(no + " " + yes, [receipt, privateFile], caseId!);
    expect(pending.accountMessages.map(m => m.text)).to.include(reply);
    const destination = await prisma.case.create({ data: { userId: scope.userId, organizationId: scope.workspace.id, caseName: "Equipment" } });
    await chooseConversationCase(scope, id, pending.turnId, "existing", destination.id, caseId!);
    const source = await caseConversationSource(scope, destination.id, pending.turnId);
    expect(source.text).to.equal(yes);
    expect(source.documentIds).to.deep.equal([receipt]);
    const other = await openConversation(scope, randomUUID(), destination.id);
    expect(other.messages.map(m => m.text)).to.deep.equal([yes]);
    expect(other.documents.map(d => d.id)).to.deep.equal([receipt]);
    expect(JSON.stringify(other)).not.to.include("PLUM-397").and.not.to.include("journal.pdf");
    expect((await conversationState(scope, id)).messages.some(m => m.text.includes(no))).to.equal(true);
    decision = { destination: "current", passages: "all", documentIds: [privateFile] };
    await send("My camera has now arrived.", [privateFile], caseId!);
    expect((await conversationState(scope, id, caseId!)).documents.map(d => d.id)).not.to.include(privateFile);
  });
  it("quarantines a legacy explicit refusal while preserving its original account message and edited draft", async () => {
    const { caseId } = await send("Please open a case for my missing instrument.");
    const text = "Do not file this account number. My account number is PIN-773.";
    const turnId = randomUUID(), replyId = randomUUID();
    await prisma.clientConversationTurn.create({ data: { id: turnId, conversationId: id, replyId, text, reply: "Got it.",
      draft: "My own later wording", filing: "filed", filedCaseId: caseId } });
    await prisma.intakeMessage.create({ data: { id: turnId, caseId: caseId!, role: "user", userId: scope.userId, content: text } });
    expect((await caseFilingReviews([caseId!])).get(caseId!)?.excludedTurns).to.deep.equal([turnId]);
    const state = await conversationState(scope, id);
    expect(state.messages.find(m => m.id === replyId)?.draft).to.equal("My own later wording");
    for (const read of [() => caseConversationSource(scope, caseId!, turnId), () => ClientIntakeSvc.get(scope.workspace, caseId!)]) {
      let reason: string | undefined;
      try { await read(); } catch (err: any) { reason = err.code; }
      expect(reason).to.equal("FILING_REVIEW_REQUIRED");
    }
  });
  it("creates a case from a pending choice once and gives it the approved title", async () => {
    const visible = "Please save that I returned the bicycle.";
    decision = { destination: "ask", passages: [visible] };
    const pending = await send("Keep my gate code TOPAZ-98 private. " + visible);
    expect(pending.caseId).to.equal(null);
    const saved = await chooseConversationCase(scope, id, pending.turnId, "new");
    const again = await chooseConversationCase(scope, id, pending.turnId, "new");
    expect(saved.caseId).to.be.a("string");
    expect([again.caseId, again.revision]).to.deep.equal([saved.caseId, saved.revision]);
    expect((await ClientCaseSvc.load(scope.workspace, saved.caseId!)).caseName).to.equal("Please save that I returned the bicycle");
    expect((await caseConversationSource(scope, saved.caseId!, pending.turnId)).text).to.equal(visible);
  });
  it("rechecks an older pending turn when its owner chooses a destination and its original scope is unavailable", async () => {
    const turnId = randomUUID();
    const text = "For your ears only: the receipt number is CITRINE-48.";
    await prisma.clientConversationTurn.create({ data: { id: turnId, conversationId: id, replyId: randomUUID(), text,
      reply: "The code is CITRINE-48.", filing: "pending" } });
    latest = { hasCase: false }; decision = { destination: "unfiled" };
    let code: string | undefined;
    try { await chooseConversationCase(scope, id, turnId, "new"); } catch (e: any) { code = e.code; }
    expect(code).to.equal("CONVERSATION_CHANGED");
    expect(await prisma.case.count({ where: { userId: scope.userId } })).to.equal(0);
    await chooseConversationCase(scope, id, turnId, "unfiled");
    expect((await conversationState(scope, id)).messages.find(m => m.id === turnId)?.text).to.equal(text);
  });
  it("honors a semantic hold across turns, then resumes only for newly approved text", async () => {
    decision = { destination: "unfiled", duration: "pause" };
    await send("Let's keep our correspondence between ourselves until I say otherwise.");
    decision = { destination: "new" };
    expect((await send("My parcel with code CORAL-89 was broken.")).caseId).to.equal(null);
    decision = { destination: "new", duration: "resume" };
    const resumed = await send("Please start recording again. Please open a case for my broken lamp.");
    expect(resumed.caseId).to.be.a("string");
    expect(JSON.stringify(await conversationState(scope, id, resumed.caseId!))).not.to.include("CORAL-89");
  });
});
