import { randomUUID } from "crypto";
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientBillingSvc from "../src/services/client-billing.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import CaseQuestionsRepo from "../src/repositories/case-questions.repository";
import { chooseConversationCase, conversationState, listConversations, openConversation, sendConversationTurn } from "../src/services/client-conversation.service";
import { fileConversationEdits } from "../src/services/client-conversation-corrections.service";
import { buildCaseSummaryDocument } from "../src/utils/client-case-summary-document";

const model = require("../src/utils/chatWonder");
const edit = (detail: string, value: string, evidence = value) => ({ detail, value, evidence });

describe("account conversation case corrections", () => {
  let scope: { workspace: ClientWorkspace; userId: string };
  let id: string;
  let proposed: object;
  let review: (p: any) => object;
  let reviewAnswer: (p: any) => object;
  let seenContext: any;
  let seenReview: any;
  const restores: (() => void)[] = [];
  function stub(target: any, key: string, fn: Function) {
    const original = target[key];
    target[key] = fn;
    restores.push(() => { target[key] = original; });
  }
  async function makeCase() {
    return (await prisma.case.create({ data: { userId: scope.userId, organizationId: scope.workspace.id, caseName: "Delivery", caseAreas: [] } })).id;
  }
  beforeEach(async () => {
    const userId = randomUUID();
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    await prisma.user.create({ data: { id: userId, email: `correction-${userId}@example.com`, username: `correction-${userId}`,
      tenant: { connect: { code: "UK" } } } });
    scope = { userId, workspace: await ClientCaseSvc.workspaceFor(userId, "Client") };
    id = randomUUID();
    seenContext = seenReview = null;
    review = data => ({ accepted: data.proposed.map((_: unknown, i: number) => i) });
    reviewAnswer = () => ({ requestQuote: null, sentences: [] });
    stub(ClientBillingSvc, "pricing", async () => ({ case: { credits: 0 } }));
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(model, "getChatWonderSessionId", async () => "controlled");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.startsWith("[intake file]")) {
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
        if ("proposedSentences" in input) return { response: JSON.stringify(reviewAnswer(input)) };
        seenReview = input;
        return { response: JSON.stringify(review(seenReview)) };
      }
      seenContext = JSON.parse(prompt.slice("[intake conversation] ".length));
      return { response: JSON.stringify(proposed) };
    });
  });
  afterEach(async () => {
    for (const restore of restores.splice(0)) restore();
    if (!scope) return;
    const userId = scope.userId;
    await prisma.clientConversation.deleteMany({ where: { userId } });
    await prisma.case.deleteMany({ where: { userId } });
    await prisma.organizationMember.deleteMany({ where: { userId } });
    await prisma.organization.deleteMany({ where: { createdById: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("files opening details and corrects the same case immediately, with the client turn as source and a current next-turn context", async () => {
    await openConversation(scope, id);
    const first = "The delivery was in London. Robin was the other side. I paid £12.";
    proposed = { connection: "personal", reply: "I understand.", edits: [
      edit("place", "London", "The delivery was in London."),
      { ...edit("otherSide", "Robin", "Robin was the other side."), people: [{ name: "Robin", kind: "opponent" }] },
      edit("terms", "I paid £12."),
    ] };
    const opened = await sendConversationTurn(scope, id, { id: randomUUID(), text: first });
    const caseId = opened.caseId!;
    const initial = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(initial.formFields.opponents?.map(p => p.name)).to.deep.equal(["Robin"]);
    expect(initial.formFields.incidentTown?.text).to.equal("London");
    await ClientIntakeRepo.saveResult(caseId, { data: { ...initial, summary: "Robin was the opponent in London." }, fingerprint: "initial" }, null);
    const correction = "The delivery was in Leeds. Robin was my witness. I actually paid £21, not £12.";
    const turnId = randomUUID();
    proposed = { connection: "current", reply: "I have your correction.", edits: [
      edit("place", "Leeds", "The delivery was in Leeds."),
      { ...edit("witnesses", "Robin", "Robin was my witness."), people: [{ name: "Robin", kind: "witness" }] },
      { ...edit("terms", "I actually paid £21", "I actually paid £21, not £12."), replace: { before: "£12", after: "£21" } },
    ] };
    await sendConversationTurn(scope, id, { id: turnId, text: correction });
    await sendConversationTurn(scope, id, { id: turnId, text: correction });
    const current = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(current.summary).to.equal(null);
    expect(current.formFields.witnesses.map(p => p.name)).to.deep.equal(["Robin"]);
    expect(current.formFields.opponents).to.be.empty;
    expect(current.formFields.roleAndTerms[0]?.sources[0]?.messageId).to.equal(turnId);
    expect(current.formFields.roleAndTerms.map(t => t.text)).to.deep.equal(["I actually paid £21"]);
    expect((await CaseQuestionsRepo.find(caseId))?.plan?.turns).to.have.length(2);
    const row = await ClientCaseSvc.load(scope.workspace, caseId);
    expect(row.jurisdiction).to.equal("Leeds");
    const doc = buildCaseSummaryDocument({ title: row.caseName, tenantCode: "UK", areas: [], where: row.jurisdiction!,
      ukJurisdiction: row.ukJurisdiction, outsideUk: row.outsideUk, notes: "", documentNames: [], lang: "en", intake: current });
    expect(JSON.stringify(doc)).to.include("Leeds").and.not.include("London");
    proposed = { connection: "current", reply: "All right." };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: "Please go on." });
    expect(seenContext.known.incidentTown).to.equal("Leeds");
    expect(seenContext.known.witnesses).to.deep.equal(["Robin"]);
    expect(seenContext.known.opponents).to.be.empty;
  });

  it("requires each role and detail to survive validation using only the user's own words", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const text = "Robin spoke in the meeting. I want a refund.";
    proposed = { connection: "current", reply: "I marked Robin as the opponent and added the penalty of £200.", draft: "A court awarded £200.",
      suggestions: ["Check the £200 penalty"], edits: [
      { ...edit("witnesses", "Robin", "Robin spoke in the meeting."), people: [{ name: "Robin", kind: "judge" }] },
      { ...edit("otherSide", "Robin", "Robin spoke in the meeting."), people: [{ name: "Robin", kind: "opponent" }] },
      edit("status", "A court awarded £200."), edit("goal", "I want a refund."),
    ] };
    review = data => ({ accepted: data.proposed.flatMap((e: any, i: number) => e.detail === "goal" ? [i] : []) });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect(state.messages.at(-1)?.text).to.include("I want a refund.").and.not.include("opponent").and.not.include("£200");
    expect(state.messages.at(-1)?.suggestions).to.be.empty;
    expect(state.messages.find(m => m.role === "user")?.text).to.equal(text);
    expect(seenReview.clientMessage).to.equal(text);
    expect(JSON.stringify(seenReview)).not.to.include("£200").and.not.to.include("judge");
    const current = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(current.people).to.be.empty;
    expect(current.goals.map(g => g.text)).to.deep.equal(["I want a refund."]);
    expect(current.facts).to.be.empty;
  });

  it("keeps the source message and responds in Filipino when the reviewer accepts no edits", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const text = "Nagsalita si Robin sa pulong.";
    proposed = { connection: "current", reply: "Naitala ko si Robin bilang kalaban.", edits: [
      { ...edit("otherSide", "Robin", text), people: [{ name: "Robin", kind: "opponent" }] },
    ] };
    review = () => ({ accepted: [] });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text, language: "fil" });
    expect(state.messages.at(-1)?.text).to.include("Alin ang gusto mong itama").and.not.include("kalaban");
    expect(state.messages.find(m => m.role === "user")?.text).to.equal(text);
    expect(await CaseQuestionsRepo.find(caseId)).to.equal(null);
  });

  it("preserves an independently verified answer to a direct request alongside a rejected correction", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const request = "Can you suggest a neutral subject line for an email requesting an update?";
    const text = "Robin spoke in the meeting. " + request;
    const answer = "A neutral subject line would be “Request for an update”.";
    proposed = { connection: "current", reply: "I’ve marked Robin as the opponent. " + answer, edits: [
      { ...edit("otherSide", "Robin", "Robin spoke in the meeting."), people: [{ name: "Robin", kind: "opponent" }] },
    ] };
    review = () => ({ accepted: [] });
    reviewAnswer = data => {
      expect(data.acceptedEdits).to.be.empty;
      expect(data.proposedSentences).to.deep.equal(["I’ve marked Robin as the opponent.", answer]);
      return { requestQuote: request, sentences: [1] };
    };
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect(state.messages.at(-1)?.text).to.equal(answer + "\n\nI’ve kept your message in our conversation. Which detail should I correct, and what should it say?");
    expect(await CaseQuestionsRepo.find(caseId)).to.equal(null);
  });

  it("discards an ungrounded answer selection when every proposed correction fails structural validation", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const text = "I don’t know the amount.";
    proposed = { connection: "current", reply: "The file shows a £200 payment.", edits: [edit("status", "£200")] };
    reviewAnswer = () => ({ requestQuote: "What amount did I pay?", sentences: [0] });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect(state.messages.at(-1)?.text).not.to.include("£200");
    expect(state.messages.at(-1)?.text).to.include("Which detail should I correct");
  });

  it("defers pending corrections until the user chooses a destination and refuses a different owner or assistant message", async () => {
    const originalId = await makeCase(), destination = await makeCase();
    await openConversation(scope, id, originalId);
    const text = "The incident happened in Leeds. I want a written explanation.";
    const turnId = randomUUID();
    proposed = { connection: "separate", reply: "Which case should I use?", edits: [
      edit("goal", "I want a written explanation."), edit("place", "Leeds", "The incident happened in Leeds."),
    ] };
    await sendConversationTurn(scope, id, { id: turnId, text });
    expect(await CaseQuestionsRepo.find(originalId)).to.equal(null);
    await prisma.case.update({ where: { id: destination }, data: { jurisdiction: "Cardiff" } });
    await chooseConversationCase(scope, id, turnId, "existing", destination);
    expect((await ClientIntakeSvc.get(scope.workspace, destination)).goals.map(g => g.sources[0]?.messageId)).to.deep.equal([turnId]);
    expect((await ClientCaseSvc.load(scope.workspace, destination)).jurisdiction).to.equal("Cardiff");
    expect(await CaseQuestionsRepo.find(originalId)).to.equal(null);
    const t = await prisma.clientConversationTurn.findUniqueOrThrow({ where: { id: turnId } });
    for (const [s, msg] of [[{ ...scope, userId: randomUUID() }, turnId], [{ ...scope, workspace: { ...scope.workspace, id: randomUUID() } }, turnId],
      [scope, t.replyId]] as const) {
      let status;
      try { await prisma.$transaction(tx => fileConversationEdits(tx, s, destination, msg, t.corrections)); }
      catch (err: any) { status = err.status ?? err.statusCode; }
      expect(status).to.equal(404);
    }
  });

  it("rolls back the message, reply and conversation revision if the case plan was being replaced", async () => {
    const caseId = await makeCase();
    const conversation = await openConversation(scope, id, caseId);
    await prisma.caseQuestions.create({ data: { caseId, status: "PLANNING" } });
    const text = "I want a refund.";
    const turnId = randomUUID();
    proposed = { connection: "current", reply: "Thanks.", edits: [edit("goal", text)] };
    let status;
    try { await sendConversationTurn(scope, id, { id: turnId, text }); } catch (err: any) { status = err.status ?? err.statusCode; }
    expect(status).to.equal(409);
    expect(await prisma.intakeMessage.count({ where: { caseId } })).to.equal(0);
    expect(await prisma.clientConversationTurn.count({ where: { conversationId: id } })).to.equal(0);
    expect((await prisma.clientConversation.findUniqueOrThrow({ where: { id } })).revision).to.equal(conversation.revision);
  });

  it("only files relevant, eligible earlier user messages when a case emerges", async () => {
    await openConversation(scope, id);
    const earlier: string[] = [];
    for (const [connection, text] of [
      ["private", "Please keep my private note outside the case."],
      ["general", "Generally, what is a reference number?"],
      ["unclear", "Here is the reference on the envelope."],
    ]) {
      const turnId = randomUUID();
      earlier.push(turnId);
      proposed = { connection, reply: "I understand." };
      await sendConversationTurn(scope, id, { id: turnId, text });
    }
    const current = randomUUID();
    proposed = { connection: "personal", reply: "I can help you prepare.", relatedTurnIds: earlier };
    const state = await sendConversationTurn(scope, id, { id: current, text: "That envelope is about my delivery claim." });
    expect(state.caseId).to.be.a("string");
    const filed = await prisma.intakeMessage.findMany({ where: { caseId: state.caseId!, role: "user" } });
    expect(filed.map(t => t.id)).to.have.members([earlier[2], current]);
    expect(state.messages.filter(t => t.role === "user")).to.have.length(4);
    proposed = { connection: "current", reply: "I can help with that." };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: "Summarize this case." });
    expect(seenContext.history.map((t: {id: string}) => t.id)).not.to.include(earlier[0]);
  });

  it("hides the conversation of an archived or pending-deletion case in account history and on direct access", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    async function visible() {
      let allowed = true;
      try { await conversationState(scope, id); } catch (err: any) {
        expect(err.statusCode).to.equal(404);
        allowed = false;
      }
      expect((await listConversations(scope)).conversations.some(c => c.id === id)).to.equal(allowed);
      return allowed;
    }
    expect(await visible()).to.equal(true);
    await prisma.case.update({ where: { id: caseId }, data: { status: "ARCHIVED" } });
    expect(await visible()).to.equal(false);
    await prisma.case.update({ where: { id: caseId }, data: { status: "ACTIVE", clientPurgeAt: new Date() } });
    expect(await visible()).to.equal(false);
    await prisma.case.update({ where: { id: caseId }, data: { clientPurgeAt: null } });
    expect(await visible()).to.equal(true);
  });

  it("can retry the identical turn after a provider outage and creates only one case", async () => {
    await openConversation(scope, id);
    const input = { id: randomUUID(), text: "I need help preparing for a possible delivery claim." };
    const runModel = model.callChatWonderRest;
    let first = true;
    stub(model, "callChatWonderRest", async (...args: unknown[]) => {
      if (first) {
        first = false;
        throw new Error("provider unavailable");
      }
      return runModel(...args);
    });
    proposed = { connection: "personal", reply: "I can help you prepare." };
    let failure;
    try { await sendConversationTurn(scope, id, input); } catch (err) { failure = err; }
    expect(failure).to.be.instanceOf(Error);
    expect(await prisma.clientConversationTurn.count({ where: { conversationId: id } })).to.equal(0);
    expect(await prisma.case.count({ where: { organizationId: scope.workspace.id } })).to.equal(0);
    const state = await sendConversationTurn(scope, id, input);
    expect((await sendConversationTurn(scope, id, input)).caseId).to.equal(state.caseId);
    expect(await prisma.case.count({ where: { organizationId: scope.workspace.id } })).to.equal(1);
    expect(await prisma.clientConversationTurn.count({ where: { conversationId: id } })).to.equal(1);
  });
});
