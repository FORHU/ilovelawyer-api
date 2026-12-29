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
import LegacyConversationSvc from "../src/services/client-legacy-conversation.service";
import logger from "../src/utils/logger";
import { openIntakeMessage } from "../src/utils/intake-message-content";

const model = require("../src/utils/chatWonder");
const edit = (detail: string, value: string, evidence = value) => ({ detail, value, evidence });

describe("account conversation case corrections", () => {
  let scope: { workspace: ClientWorkspace; userId: string };
  let id: string;
  let proposed: object;
  let malformedOnce: string | null;
  let review: (p: any) => object;
  let roles: (p: any) => object;
  let reviewAnswer: (p: any) => object;
  let assess: (p: any) => object;
  let revised: {reply: string; draft?: string | null; suggestions?: string[]};
  let seenContext: any;
  let seenReview: any;
  let reviewDraft: ((input: any) => object) | undefined;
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
    reviewDraft = undefined;
    malformedOnce = null;
    review = data => ({ accepted: data.proposed.map((_: unknown, i: number) => i) });
    roles = () => ({ withdrawn: [] });
    reviewAnswer = () => ({ requestQuote: null, sentences: [] });
    assess = data => ({ missingEdits: [], reply: "keep", draft: "keep", suggestions: data.reviewTurn.suggestions.map((_: string, i: number) => i), correctionRequested: false });
    revised = { reply: "", suggestions: [], draft: null };
    stub(ClientBillingSvc, "pricing", async () => ({ case: { credits: 0 } }));
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(model, "getChatWonderSessionId", async () => "controlled");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.startsWith("[intake file]")) {
        const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
        if (input.draftReview) return { response: JSON.stringify(reviewDraft?.(input.draftReview) ?? {}) };
        if ("reviewTurn" in input) {
          const connection = (proposed as { connection: string }).connection;
          const destination = ({ personal: "new", current: "current", private: "unfiled", general: "general", unclear: "candidate", separate: "ask" } as Record<string,string>)[connection];
          return { response: JSON.stringify({ filing: { destination, evidence: input.clientMessage, passages: "all", documentIds: input.selectedDocumentIds, duration: "turn" }, ...assess(input) }) };
        }
        if ("proposedSentences" in input) return { response: JSON.stringify(reviewAnswer(input)) };
        if ("roleCorrections" in input) return { response: JSON.stringify(roles(input)) };
        seenReview = input;
        return { response: JSON.stringify(review(seenReview)) };
      }
      seenContext = JSON.parse(prompt.slice("[intake conversation] ".length));
      if (seenContext.task === "answer") return { response: JSON.stringify(revised) };
      if (malformedOnce) {
        const response = malformedOnce;
        malformedOnce = null;
        return { response };
      }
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

  describe("a kept reply on a turn with a rejected fact edit (#899)", () => {
    const text = "My employer has not paid my September wages. Should I file a complaint with the labour office?";
    const reply = "You can complain to the labour office about unpaid wages. Keep your payslips and messages about pay.";
    let warnings: { message: string; meta: any }[];
    beforeEach(() => {
      warnings = [];
      stub(logger, "warn", (message: string, meta: unknown) => { warnings.push({ message, meta }); return logger; });
      proposed = { connection: "current", reply, suggestions: [], edits: [edit("fact", "unpaid September wages")] };
      review = () => ({ accepted: [] });
    });

    it("delivers the reply when the final review keeps it, instead of the fallback line", async () => {
      const caseId = await makeCase();
      await openConversation(scope, id, caseId);
      const finals: string[] = [];
      assess = data => {
        if (data.final) finals.push(data.reviewTurn.reply);
        return { missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: false };
      };
      const state = await sendConversationTurn(scope, id, { id: randomUUID(), text });
      expect(state.messages.at(-1)?.text).to.equal(reply);
      expect(state.messages.at(-1)).to.include({ replyNeedsRetry: false });
      expect(finals).to.deep.equal([reply]);
      expect(warnings.map(w => w.message)).not.to.include("Client conversation: reply unavailable");
    });

    it("keeps the fallback when the final review rejects the reply, logs the steps without text, and regenerates on resend", async () => {
      const caseId = await makeCase();
      await openConversation(scope, id, caseId);
      assess = data => ({ missingEdits: [], reply: data.final ? "rewrite" : "keep", draft: "omit", suggestions: [], correctionRequested: false });
      const state = await sendConversationTurn(scope, id, { id: randomUUID(), text });
      expect(state.messages.at(-1)).to.include({ text: "Your message has been recorded.", replyUnavailable: true });
      const logged = warnings.find(w => w.message === "Client conversation: reply unavailable");
      expect(logged?.meta).to.include({ review: "keep", rejectedEdit: true, independentAnswer: "unavailable", rewrite: "unavailable", keptReplyCheck: "rewrite" });
      expect(JSON.stringify(warnings)).not.to.include("September").and.not.include("labour");

      const read = await LegacyConversationSvc.questions(scope.workspace, scope.userId, caseId);
      expect(read.messages.at(-1)).to.include({ role: "assistant", replyNeedsRetry: true, replyUnavailable: true,
        text: "Your message has been recorded." });

      revised = { reply: "Yes, you can complain to the labour office.", suggestions: [] };
      assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: false });
      const after = await LegacyConversationSvc.converse(scope.workspace, scope.userId, caseId, { after: null, text });
      expect(after.messages.at(-1)).to.include({ role: "assistant", text: revised.reply, replyNeedsRetry: false });
      expect(after.messages.filter(m => m.role === "user")).to.have.length(1);
    });
  });

  describe("a turn with no reply shows only the recorded note, kept out of the case (#926)", () => {
    beforeEach(() => {
      stub(logger, "warn", () => logger);
      proposed = { connection: "current", reply: "Draft that the review rejects.", suggestions: [], edits: [] };
      assess = () => ({ missingEdits: [], reply: "rewrite", draft: "omit", suggestions: [], correctionRequested: false });
      revised = { reply: "" };
    });

    it("saves the client's message, shows the note after it and copies nothing else into the case", async () => {
      const caseId = await makeCase();
      await openConversation(scope, id, caseId);
      const turnId = randomUUID();
      const text = "My landlord kept my deposit after I moved out in March.";
      const sent = await sendConversationTurn(scope, id, { id: turnId, text }, caseId);
      expect(sent.messages.map(m => [m.role, m.text, "replyUnavailable" in m && m.replyUnavailable]))
        .to.deep.equal([["user", text, false], ["assistant", "Your message has been recorded.", true]]);
      expect(sent.messages.at(-1)).to.include({ replyToId: turnId, replyNeedsRetry: true });
      const onCase = await prisma.intakeMessage.findMany({ where: { caseId } });
      expect(onCase.map(m => [m.id, m.role])).to.deep.equal([[turnId, "user"]]);

      const reloaded = await conversationState(scope, id, caseId);
      expect(reloaded.messages.map(m => m.text)).to.deep.equal([text, "Your message has been recorded."]);
      const read = await LegacyConversationSvc.questions(scope.workspace, scope.userId, caseId);
      expect(read.messages.map(m => [m.role, m.text, "replyUnavailable" in m && m.replyUnavailable])).to.deep.equal([
        ["user", text, false], ["assistant", "Your message has been recorded.", true]]);

      // The next turn's model never reads the note as something the AI said.
      proposed = { connection: "current", reply: "Did you get a deposit protection certificate?", suggestions: [], edits: [] };
      assess = data => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: data.reviewTurn.suggestions.map((_: string, i: number) => i), correctionRequested: false });
      const next = await sendConversationTurn(scope, id, { id: randomUUID(), text: "What should I do next?" }, caseId);
      expect(JSON.stringify(seenContext.history)).not.to.include("recorded");
      expect(next.messages.map(m => m.role)).to.deep.equal(["user", "assistant", "user", "assistant"]);
      expect(next.messages.at(-1)).to.include({ text: "Did you get a deposit protection certificate?", replyUnavailable: false });
      expect(await prisma.intakeMessage.count({ where: { caseId, role: "assistant" } })).to.equal(1);
    });

    it("words the note in Korean and Tagalog", async () => {
      const caseId = await makeCase();
      await openConversation(scope, id, caseId);
      const ko = await sendConversationTurn(scope, id, { id: randomUUID(), text: "보증금을 돌려받지 못했어요.", language: "ko" }, caseId);
      expect(ko.messages.at(-1)?.text).to.equal("메시지가 기록되었어요.");
      const tl = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Hindi ibinalik ang deposito ko.", language: "fil" }, caseId);
      expect(tl.messages.at(-1)?.text).to.equal("Naitala na ang mensahe mo.");
      expect(await prisma.intakeMessage.count({ where: { caseId, role: "assistant" } })).to.equal(0);
    });
  });

  it("recovers an omitted correction and answers a separate writing request without repeating a known question", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    await prisma.case.update({ where: { id: caseId }, data: { jurisdiction: "Newport" } });
    const input = { id: randomUUID(), text: "The handover was in Bath. Could you suggest a subject for asking for the receipt?" };
    proposed = { connection: "current", reply: "I've updated the file. Which town was it?", suggestions: ["Find a lawyer"], edits: [] };
    revised = { reply: "Subject: Receipt for the handover", suggestions: [] };
    assess = data => data.reviewTurn.reply === revised.reply
      ? { missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: false }
      : { missingEdits: [edit("place", "Bath", "The handover was in Bath.")], reply: "rewrite", draft: "omit", suggestions: [], correctionRequested: true };
    const state = await sendConversationTurn(scope, id, input);
    expect(state.messages.at(-1)?.text).to.include(revised.reply).and.not.include("Which town");
    expect(state.messages.at(-1)?.suggestions).to.be.empty;
    expect((await ClientCaseSvc.load(scope.workspace, caseId)).jurisdiction).to.equal("Bath");
    expect((await sendConversationTurn(scope, id, input)).messages.at(-1)?.text).to.equal(state.messages.at(-1)?.text);
  });

  it("omits an ungrounded draft after reopening and preserves an independent direct answer", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const input = { id: randomUUID(), text: "Uma witnessed the handover. Give me a neutral heading." };
    proposed = { connection: "current", reply: "Handover notes", draft: "Uma admitted fault.", edits: [] };
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: false });
    await sendConversationTurn(scope, id, input);
    const reply = (await conversationState(scope, id)).messages.at(-1);
    expect(reply?.text).to.equal("Handover notes");
    expect(reply?.draft).to.equal(null);
  });

  it("keeps independently reviewed amounts and dated client statements outside the matching fields", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const text = "I collected the parcel on 8 May. I paid 42 at collection.";
    proposed = { connection: "current", reply: "I can help organize your receipts.", edits: [
      edit("fact", "I collected the parcel on 8 May."), edit("fact", "I paid 42 at collection."),
    ] };
    const messageId = randomUUID();
    await sendConversationTurn(scope, id, { id: messageId, text });
    const facts = (await ClientIntakeSvc.get(scope.workspace, caseId)).facts.filter(f => f.sources.some(s => s.messageId === messageId));
    expect(facts.map(f => f.text)).to.have.members(["I collected the parcel on 8 May.", "I paid 42 at collection."]);
    expect(new Set(facts.map(f => f.id)).size).to.equal(2);
  });

  it("reviews nested relationship values from their literal Filipino sentence without assigning a party role", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const evidence = "Si Dani ang may-ari ng puwesto at ako ang umuupa.";
    proposed = { connection: "current", reply: "Nauunawaan ko.", edits: [
      { detail: "relationship", value: { people: [{ name: "Dani", kind: "other" }], relation: "may-ari ng puwesto" }, evidence },
      { detail: "relationship", value: { relation: "umuupa sa puwesto" }, evidence },
    ] };
    const messageId = randomUUID();
    await sendConversationTurn(scope, id, { id: messageId, text: "Itatama ko. " + evidence });
    expect(seenReview?.proposed).to.deep.equal([{ detail: "relationship", evidence, value: evidence }]);
    const reopened = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(reopened.formFields.relationship?.map(v => v.text)).to.deep.equal([evidence]);
    expect(reopened.formFields.relationship?.[0].sources[0]).to.include({ messageId, quote: evidence });
    expect(reopened.formFields.opponents).to.be.empty;
    expect(reopened.people).to.be.empty;
  });

  it("coalesces two accepted wordings of the same sourced correction and preserves other claims", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const corrected = "Tess was collecting another bike and did not see the handover.";
    const evidence = "Correction: " + corrected;
    const separate = "I brought the inspection photographs.";
    proposed = { connection: "current", reply: "OK", edits: [
      edit("fact", corrected, evidence), { detail: "witness", value: corrected, evidence },
      edit("fact", separate, evidence + " " + separate),
    ] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: evidence + " " + separate });
    const saved = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(saved.facts.map(f => f.text)).to.have.members([corrected, separate]);
    expect(saved.facts.find(f => f.text === corrected)?.sources[0].quote).to.equal(evidence);
    proposed = { connection: "current", reply: "OK", edits: [edit("fact", corrected)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: corrected });
    const later = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(later.facts.filter(f => f.text === corrected)).to.have.length(2);
  });

  it("processes a detailed opening with more facts than matching fields and supersedes only the corrected account", async () => {
    await openConversation(scope, id);
    const first = "I collected batch 1 on 4 June.";
    const details = [first, ...Array.from({length: 8}, (_, i) => `I labelled parcel ${i+2} before dispatch.`)];
    const original = randomUUID();
    proposed = { connection: "personal", reply: "I can help organize the dispatch record.", edits: details.map(v => edit("fact", v)) };
    const state = await sendConversationTurn(scope, id, { id: original, text: "This is my case. " + details.join(" ") });
    const caseId = state.caseId!;
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text)).to.include.members(details);
    const correction = "I collected batch 1 on 5 June.";
    proposed = { connection: "current", reply: "Do you have the collection slip?", edits: [
      { ...edit("fact", correction), previous: { messageId: original, quote: first } },
    ] };
    review = d => ({ accepted: [0], replacements: [{ edit: 0, claim: d.priorClientFacts.findIndex((p: any) => p.quote === first) }] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: "I need to correct the date. " + correction });
    expect(seenReview.earlierFacts.provenance).to.deep.include.members([
      {claim:first, sources:[{author:"CLIENT", messageId:original, quote:first}]},
    ]);
    const facts = (await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text);
    expect(facts).to.include.members([correction, ...details.slice(1)]).and.not.include(first);
  });

  it("uses earlier account conversation to answer a follow-up before a case exists", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "Try columns for date and sender.", edits: [] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: "Can you suggest columns for my practice email log?" });
    proposed = { connection: "general", reply: "Which template?", edits: [] };
    revised = { reply: "Add a column for the subject alongside date and sender." };
    assess = data => ({ missingEdits: [], reply: data.final ? "keep" : "rewrite", draft: "keep", suggestions: [], correctionRequested: false });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Add one more column to that." });
    expect(seenContext.history.map((m: {text: string}) => m.text)).to.include("Try columns for date and sender.");
    expect(state.messages.at(-1)?.text).to.equal(revised.reply);
    expect(state.caseId).to.equal(null);
  });

  it("preserves the prior account when the reviewer accepts only the new assertion", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const first = "I rented 82 chairs.", firstId = randomUUID();
    proposed = { connection: "current", reply: "Understood.", edits: [edit("fact", first)] };
    await sendConversationTurn(scope, id, { id: firstId, text: first });
    const next = "I paid 86 for the room.";
    proposed = { connection: "current", reply: "Understood.", edits: [
      { ...edit("fact", next), previous: { messageId: firstId, quote: first } },
    ] };
    review = () => ({ accepted: [0], replacements: [] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: next });
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text)).to.have.members([first, next]);
  });

  it("preserves a witness when a later account only mentions transportation", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const first = "Morgan witnessed the delivery.";
    proposed = { connection: "current", reply: "Understood.", edits: [
      { ...edit("witnesses", first), people: [{ name: "Morgan", kind: "witness" }] },
    ] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: first });
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = () => ({ accepted: [0], roleChanges: [{ edit: 0, name: "Morgan", from: "witness", to: "other" }] });
    for (const next of ["Morgan drove me to the depot.", "Morgan was a witness who did not drive."]) {
      proposed = { connection: "current", reply: "Understood.", edits: [edit("fact", next)] };
      await sendConversationTurn(scope, id, { id: randomUUID(), text: next });
      const file = await ClientIntakeSvc.get(scope.workspace, caseId);
      expect(file.formFields.witnesses.map(p => p.name)).to.deep.equal(["Morgan"]);
      expect(file.facts.map(f => f.text)).to.include(next);
    }
    const limit = "Correction: Morgan only drove me there.";
    proposed = { connection: "current", reply: "Understood.", edits: [edit("fact", limit)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: limit });
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).formFields.witnesses).to.be.empty;
  });

  it("uses a reviewed source reference to replace a corrected quantity without erasing another account", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const first = "I counted 48 crates.", separate = "The dispatch note says 50 crates.";
    proposed = { connection: "current", reply: "We can keep track of both counts.", edits: [edit("fact",first),edit("fact",separate)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: first + " " + separate });
    const current = "I meant 46 crates.";
    proposed = { connection: "current", reply: "Here is a line for the order form.", edits: [edit("quantity","46 crates",current)] };
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = d => ({ accepted: [0], replacements: [{ edit: 0, claim: d.priorClientFacts.findIndex((c: any) => c.quote === first) }] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: current });
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text)).to.have.members([current, separate]);
  });

  for (const example of [
    { name: "Morgan", first: "Morgan saw the delivery.", later: "Morgan was collecting another carton and did not see the delivery.", declared: true },
    { name: "지우", first: "지우는 열쇠를 돌려주는 것만 봤어요.", later: "지우는 열쇠를 돌려주는 것도 보지 못했고 전화로만 들었어요.", declared: false },
  ]) it("resolves a linked client witness correction using both original passages for " + example.name, async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const firstId = randomUUID();
    proposed = { connection: "current", reply: "OK", edits: [
      { ...edit("witnesses", example.first), people: [{ name: example.name, kind: "witness" }] },
    ] };
    await sendConversationTurn(scope, id, { id: firstId, text: example.first });
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    proposed = { connection: "current", reply: "OK", edits: [edit("fact", example.later)] };
    review = input => ({ accepted: [0], replacements: [{ edit: 0, claim: 0 }],
      ...(example.declared && { roleChanges: [{ edit: 0, name: example.name, from: "witness", to: "other" }] }) });
    let seen: unknown;
    roles = data => {
      seen = data.roleCorrections[0];
      return { withdrawn: [{ index: 0, quote: example.later, to: "other" }] };
    };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: example.later });
    expect(seen).to.deep.include({ name: example.name, from: "witness", previous: example.first, current: example.later });
    const reopened = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(reopened.people.map(p => [p.name, p.kind])).to.deep.equal([[example.name, "other"]]);
    expect(reopened.formFields.witnesses).to.be.empty;
    expect(reopened.facts.map(f => f.text)).to.include(example.later);
  });

  it("preserves the earlier role when the client denies observing a separate event", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const earlier = "Rowan saw the delivery.";
    proposed = { connection: "current", reply: "OK", edits: [
      { ...edit("witnesses", earlier), people: [{ name: "Rowan", kind: "witness" }] },
    ] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: earlier });
    const correction = "Rowan did not see payment at the bank.";
    proposed = { connection: "current", reply: "OK", edits: [edit("fact", correction)] };
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = () => ({ accepted: [0], replacements: [{ edit: 0, claim: 0 }],
      roleChanges: [{ edit: 0, name: "Rowan", from: "witness", to: "unknown" }] });
    roles = () => ({ withdrawn: [] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: correction });
    const reopened = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(reopened.formFields.witnesses.map(p => p.name)).to.deep.equal(["Rowan"]);
    expect(reopened.facts.map(f => f.text)).to.include(correction);
  });

  it("resolves an accepted participant proposal that conflicts with the reviewed role and its earlier unstructured account", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const earlier = "I repaired the bicycle. Quinn saw the collection.";
    proposed = { connection: "current", reply: "OK", edits: [edit("fact", earlier)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: earlier });
    const correction = "Quinn collected a different bike and did not see the collection.";
    proposed = { connection: "current", reply: "OK", edits: [
      { ...edit("witnesses", correction), people: [{ name: "Quinn", kind: "witness" }] },
    ] };
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = () => ({ accepted: [0], replacements: [{ edit: 0, claim: 0 }],
      roleChanges: [{ edit: 0, name: "Quinn", from: "witness", to: "other" }] });
    roles = () => ({ withdrawn: [{ index: 0, quote: correction, previousQuote: "Quinn saw the collection.", to: "other" }] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: correction });
    const reopened = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(reopened.formFields.witnesses).to.be.empty;
    expect(reopened.people.map(p => [p.name, p.kind])).to.deep.equal([["Quinn", "other"]]);
    expect(reopened.facts.map(f => f.text)).to.include.members(["I repaired the bicycle.", correction]).and.not.include(earlier);
  });

  it("projects a verified role correction even if the first reader filed it as ordinary prose", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const first = "Morgan and Jan witnessed delivery.";
    proposed = { connection: "current", reply: "We can organize the delivery records.", edits: [
      { ...edit("witnesses", first), people: [{ name: "Morgan", kind: "witness" }, { name: "Jan", kind: "witness" }] },
    ] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: first });
    const correction = "Correction: Morgan did not see the delivery. Morgan was the driver.";
    proposed = { connection: "current", reply: "We can distinguish each person's involvement.", edits: [edit("fact", correction)] };
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = () => ({ accepted: [0], roleChanges: [{ edit: 0, name: "Morgan", from: "witness", to: "other" },
      { edit: 0, name: "Jan", from: "witness", to: "unknown" }] });
    await sendConversationTurn(scope, id, { id: randomUUID(), text: correction });
    const snapshot = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(snapshot.formFields.witnesses.map(p => p.name)).to.deep.equal(["Jan"]);
    expect(snapshot.people.find(p => p.name === "Morgan")?.kind).to.equal("other");
    expect(snapshot.facts.map(f => f.text)).to.include(correction);
  });

  it("returns answer choices for the date gap and hides old question buttons when reopened", async () => {
    await openConversation(scope, id);
    const bad = "Where could I check the date if the chat view does not show it?";
    const answer = "I need to check the date";
    proposed = { connection: "general", reply: "What date and time does that message show?", suggestions: [bad, "6 November", answer] };
    const inputId = randomUUID();
    const sent = await sendConversationTurn(scope, id, { id: inputId, text: "Help me check the date of a message." });
    expect(sent.messages.at(-1)?.suggestions).to.deep.equal([answer]);
    await prisma.clientConversationTurn.update({ where: { id: inputId }, data: { suggestions: [bad, answer] } });
    expect((await conversationState(scope, id)).messages.at(-1)?.suggestions).to.deep.equal([answer]);
  });

  it("lets the client defer an open factual question even if the reviewer offered no usable replies", async () => {
    await openConversation(scope, id);
    assess = () => ({ reply: "keep", draft: "omit", suggestions: [] });
    proposed = { connection: "general", reply: "What date and time does the latest message show?", suggestions: [] };
    const turn = (text: string) => sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect((await turn("I have the chat open.")).messages.at(-1)?.suggestions).to.deep.equal(["I need to check the date"]);
    proposed = { connection: "general", reply: "We can leave the date open.", suggestions: [] };
    revised = { reply: "We can leave the date open.", suggestions: [] };
    const deferred = (await turn("I need to check the date")).messages.at(-1);
    expect(deferred?.text).to.equal("We can leave the date open.");
    expect(deferred?.suggestions).to.deep.equal([]);
    proposed = { connection: "general", reply: "How can I help?", suggestions: [] };
    revised = { reply: "How can I help?", suggestions: [] };
    expect((await turn("Hi")).messages.at(-1)?.suggestions).to.deep.equal([]);
  });

  it("offers a task-specific preparation action after practical help and excludes it from a factual follow-up", async () => {
    await openConversation(scope, id);
    const label = "Group the inspection photos by room";
    proposed = { connection: "general", reply: "A photo log can group the inspection photos by room.", suggestions: [label, "Group the 900 photos", "Where should I start"] };
    const turn = (text: string) => sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect((await turn("Help me organize my inspection photos.")).messages.at(-1)?.suggestions).to.deep.equal([label]);
    proposed = { connection: "general", reply: "What date was the inspection?", suggestions: [label, "Shorten the draft"] };
    revised = { reply: "What date was the inspection?", suggestions: [label, "Shorten the draft"] };
    const followUp = (await turn("I have the inspection record open.")).messages.at(-1);
    expect(followUp?.text).to.equal("What date was the inspection?");
    expect(followUp?.suggestions).to.deep.equal(["I need to check the date"]);
  });

  it("retains a checked draft action across a draft rewrite that proposed no quick replies", async () => {
    await openConversation(scope, id);
    const safe = "Shorten the draft";
    const assertions = ["I sent the request.", "I can organise your inspection records.", "Could you find me a lawyer?",
      "Could you include the £900 penalty?"];
    proposed = { connection: "general", reply: "I have sent your message.", suggestions: [safe, ...assertions.slice(0, 3)] };
    revised = { reply: "I sent it.", draft: "Could you share the inspection photographs?", suggestions: [assertions[3]] };
    assess = data => ({ reply: "rewrite", draft: data.final ? "keep" : "rewrite",
      suggestions: data.reviewTurn.suggestions.map((_: string, i: number) => i), safeParagraphs: [], correctionRequested: false });
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Could you draft a neutral request for the inspection photographs?" });
    expect(result.messages.at(-1)?.draft).to.equal(revised.draft);
    expect(result.messages.at(-1)?.suggestions).to.deep.equal([safe]);
    expect((await conversationState(scope, id)).messages.at(-1)?.suggestions).to.deep.equal([safe]);
  });

  it("checks a replacement action against the delivered answer when the proposed quick replies speak for the client", async () => {
    const safe = "Show me an example";
    proposed = { connection: "general", reply: "Ask for the inspection record.", suggestions: ["I can organise your account.", "I'll gather my evidence."] };
    const requests: any[] = [];
    assess = data => {
      requests.push(data);
      return { missingEdits: [], reply: "keep", draft: "omit", correctionRequested: false,
        suggestions: data.reviewTurn.suggestions.map((_: string, i: number) => i), suggestedReply: safe };
    };
    await openConversation(scope, id);
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text: "How could I ask for the inspection record?" });
    expect(result.messages.at(-1)?.suggestions).to.deep.equal([safe]);
    expect(requests.some(r => r.final && r.reviewTurn.reply === "Ask for the inspection record." && r.reviewTurn.suggestions.includes(safe))).to.equal(true);
    assess = data => ({ reply: "keep", draft: "omit", suggestions: [], suggestedReply: data.final ? safe : "Could you add Tess as the inspector?" });
    const next = await sendConversationTurn(scope, id, { id: randomUUID(), text: "How could I explain the inspection request?" });
    expect(next.messages.at(-1)?.suggestions).to.deep.equal([]);
  });

  it("answers a submitted quick reply without treating the offered action as a client-verified fact", async () => {
    const caseId = await makeCase(); await openConversation(scope, id, caseId);
    const question = "Compare the two accounts";
    proposed = { connection: "current", reply: "You can set out each account separately.", suggestions: [question] };
    const first = await sendConversationTurn(scope, id, { id: randomUUID(), text: "How do I compare the inspection accounts?" }, caseId);
    expect(first.messages.at(-1)?.suggestions).to.deep.equal([question]);
    proposed = { connection: "current", reply: "Start with photographs of the same area, if available.",
      edits: [edit("fact", "inspection photos", question)] };
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text: question }, caseId);
    expect(result.messages.at(-1)?.text).to.equal("Start with photographs of the same area, if available.");
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts).to.be.empty;

    const fact = "I took photos of the window at handover.";
    proposed = { connection: "current", reply: "You can compare the same angle.", edits: [edit("fact", fact)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: question + " " + fact }, caseId);
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text)).to.include(fact);
    const { messages } = await (ClientIntakeSvc as any).conversationOf({ id: caseId });
    const fromClient = messages.filter((m: { role: string }) => m.role === "user").map((m: { text: string }) => m.text);
    expect(fromClient).to.include(fact);
    expect(fromClient.join(" ")).not.to.include(question);
    expect((await conversationState(scope, id, caseId)).messages.map(m => m.text)).to.include(question);
  });

  it("keeps only replies independently approved against the extracted answer after a proposed edit is rejected", async () => {
    const caseId = await makeCase(); await openConversation(scope, id, caseId);
    const request = "How do I organize the inspection photos?";
    const safe = "Show me an example";
    const unsafe = "Could you add Tess as the handover witness?";
    proposed = { connection: "current", reply: "Use one row per photograph. Tess witnessed the handover.",
      suggestions: [unsafe, safe], edits: [edit("fact", "Tess witnessed the handover.")] };
    // The first reviewer over-approves both options; only the independent extraction
    // knows which proposed facts were rejected and which reply sentences can be kept.
    reviewAnswer = input => ({ requestQuote: request, sentences: [0],
      suggestions: Array.isArray(input.proposedSuggestions) ? [input.proposedSuggestions.indexOf(safe), 29] : [] });
    const turn = { id: randomUUID(), text: "Tess collected a separate bike. " + request };
    const result = await sendConversationTurn(scope, id, turn);
    expect(result.messages.at(-1)?.text).to.equal("Use one row per photograph.");
    expect(result.messages.at(-1)?.suggestions).to.deep.equal([safe]);
    expect((await conversationState(scope, id, caseId)).messages.at(-1)?.suggestions).to.deep.equal([safe]);
  });

  it("applies an explicitly sourced correction to the open case when the writer calls the turn personal", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const original = "I counted 18 tickets at the door.";
    proposed = { connection: "current", reply: "We can organize the receipts.", edits: [edit("fact", original)] };
    await sendConversationTurn(scope, id, { id: randomUUID(), text: original });
    const next = "Correction: I counted 16 tickets at the door.";
    proposed = { connection: "personal", reply: "Thanks for clarifying.", edits: [edit("fact", next)] };
    assess = () => ({ reply: "keep", draft: "omit", suggestions: [], correctionRequested: true,
      filing: { destination: "current", evidence: next, passages: "all", documentIds: [], duration: "turn" } });
    review = data => ({ accepted: [0], replacements: [{ edit: 0, claim: data.priorClientFacts.findIndex((f: any) => f.quote === original) }] });
    const sent = await sendConversationTurn(scope, id, { id: randomUUID(), text: next });
    expect(sent.messages.find(m => m.text === next)?.filingPending).not.to.equal(true);
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text)).to.deep.equal([next]);
  });

  it("checks the actual editable wording when the final reviewer mistakes the introduction for the draft", async () => {
    await openConversation(scope, id);
    const request = "Could you draft a subject for asking the supplier for a copy?";
    const wording = "Request for a copy of the delivery note";
    proposed = { connection: "general", reply: "A subject line might help.", edits: [] };
    revised = { reply: "Use this subject line:", draft: wording };
    assess = () => ({ missingEdits: [], reply: "rewrite", draft: "rewrite", correctionRequested: false });
    reviewDraft = input => {
      expect(input.wording).to.equal(wording);
      expect(input).not.to.have.property("reply");
      return { requested: request, approvedWording: wording };
    };
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text: request });
    expect(result.messages.at(-1)).to.include({ draft: wording, replyNeedsRetry: false });
    revised.draft = "I accept the claimed costs.";
    reviewDraft = () => ({ requested: request, approvedWording: wording });
    const wrong = await sendConversationTurn(scope, id, { id: randomUUID(), text: request });
    expect(wrong.messages.at(-1)).to.include({ draft: null, replyNeedsRetry: true });
  });

  it("delivers a separately verified requested draft when the proposed introduction is ungrounded", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "Your email has been sent.", edits: [] };
    revised = { reply: "I have sent the email.", draft: "Please confirm which day you can visit.", suggestions: [] };
    assess = data => ({ missingEdits: [], reply: "rewrite", draft: data.final ? "keep" : "omit", suggestions: [], correctionRequested: false });
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Can you draft a sentence asking when someone can visit?" });
    expect(result.messages.at(-1)).to.include({ draft: revised.draft, replyNeedsRetry: false });
    expect(result.messages.at(-1)?.text).not.to.contain("sent");
    expect(result.caseId).to.equal(null);
  });

  it("recovers once from a structurally ambiguous provider response before filing or answering", async () => {
    await openConversation(scope, id);
    malformedOnce = '{"connection":"personal","reply":"Opening a case."},"edits":"proposals"}';
    proposed = { connection: "general", reply: "We can talk through what you need.", edits: [] };
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text: "안녕하세요" });
    expect(state.caseId).to.equal(null);
    expect(state.messages.at(-1)?.text).to.equal((proposed as {reply: string}).reply);
  });

  it("returns a reviewed standalone request from a draft without an unsupported promise in the next sentence", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "I'll pay it for you.", edits: [] };
    const request = "Could you send the itemized invoice?";
    revised = { reply: "I have sent the request.", draft: request + " I will pay the balance tomorrow." };
    assess = data => ({ missingEdits: [], reply: "rewrite", draft: "rewrite", suggestions: [],
      feedback: ["Use a neutral request.", "The client has not agreed to pay."],
      ...(data.final && { standaloneDraftQuote: request }) });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Could you draft a message asking for an invoice?" });
    expect(state.messages.at(-1)).to.include({ draft: request, replyNeedsRetry: false });
    expect(seenContext.feedback).to.include("The client has not agreed to pay.");
    revised.draft = "Do not write that I will pay the balance tomorrow.";
    assess = () => ({ missingEdits: [], reply: "rewrite", draft: "rewrite", suggestions: [], standaloneDraftQuote: "I will pay the balance tomorrow." });
    const unsafe = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Keep my request neutral." });
    expect(unsafe.messages.at(-1)).to.include({ draft: null, replyNeedsRetry: true });
  });

  it("keeps exact requested wording as an editable draft when the author puts it in the reply", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "Can you tell me where this happened?", edits: [] };
    const wording = "Could you confirm the collection time?";
    revised = { reply: "You could write: " + wording, draft: null, suggestions: [] };
    assess = data => ({ missingEdits: [], reply: data.final ? "keep" : "rewrite", draft: "rewrite", suggestions: [],
      correctionRequested: false, ...(data.final && { draftQuote: wording }) });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text: "Help me phrase a collection-time enquiry." });
    expect(state.messages.at(-1)).to.include({ draft: wording, replyNeedsRetry: false });
  });

  it("keeps a useful reply and offers the same turn again when the requested draft is still missing", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "A timeline can be organized by date.", edits: [] };
    revised = { reply: "Include the sender and date for each entry.", draft: null, suggestions: [] };
    assess = data => ({ missingEdits: [], reply: "keep", draft: data.reviewTurn.draft ? "keep" : "rewrite",
      suggestions: [], correctionRequested: false });
    const input = { id: randomUUID(), text: "Can you give me an editable timeline template?" };
    const partial = await sendConversationTurn(scope, id, input);
    expect(partial.messages.at(-1)).to.include({ text: revised.reply, replyNeedsRetry: true, draft: null });
    revised.draft = "Date | Sender | Event";
    const complete = await sendConversationTurn(scope, id, input);
    expect(complete.messages.at(-1)).to.include({ draft: revised.draft, replyNeedsRetry: false });
    expect(complete.messages).to.have.length(2);
  });

  it("keeps the reviewed reply and correction receipt through two incomplete attempts to draft for the case", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const input = { id: randomUUID(), text: "The depot was in York. Please draft a line asking for its receipt." };
    proposed = { connection: "current", reply: "I can help with the receipt.", edits: [edit("place", "York", "The depot was in York.")] };
    revised = { reply: "Include the depot name and the collection date.", draft: "You have admitted liability." };
    const wording = "Please send me a copy of the depot receipt.";
    assess = data => ({ missingEdits: [], reply: "keep", draft: data.reviewTurn.draft === wording ? "keep" : "rewrite",
      suggestions: [], correctionRequested: true });
    const first = await sendConversationTurn(scope, id, input, caseId);
    revised.draft = null;
    const second = await sendConversationTurn(scope, id, input, caseId);
    for (const result of [first, second]) {
      const answer = result.messages.at(-1);
      expect(answer).to.include({ id: first.messages.at(-1)?.id, replyNeedsRetry:true, draft:null });
      expect(answer?.text).to.include("York").and.include(revised.reply).and.not.include("admitted liability");
    }
    revised.draft = wording;
    const complete = await sendConversationTurn(scope, id, input, caseId);
    expect(complete.messages.at(-1)).to.include({ id: first.messages.at(-1)?.id, replyNeedsRetry:false, draft:wording });
    expect(complete.messages.at(-1)?.text).to.include("York").and.include(revised.reply);
    expect(complete.messages).to.have.length(2);
    expect((await CaseQuestionsRepo.find(caseId))?.plan?.turns).to.have.length(1);
    expect((await conversationState(scope, id, caseId)).messages.at(-1)?.draft).to.equal(wording);
  });

  it("keeps an independently requested draft outstanding when final review approves an absent draft", async () => {
    await openConversation(scope, id);
    proposed = { connection: "general", reply: "I can help you write that.", edits: [] };
    revised = { reply: "A direct request can include the receipt number.", draft: null };
    assess = data => ({ missingEdits: [], reply: "keep", draft: data.final ? "keep" : "rewrite",
      suggestions: [], correctionRequested:false });
    const input = { id: randomUUID(), text: "Please draft a polite request for a receipt." };
    const partial = await sendConversationTurn(scope, id, input);
    expect(partial.messages.at(-1)).to.include({ text: revised.reply, draft:null, replyNeedsRetry:true });
    revised.draft = "   ";
    const retry = await sendConversationTurn(scope, id, input);
    expect(retry.messages.at(-1)).to.include({ id:partial.messages.at(-1)?.id, draft:null, replyNeedsRetry:true });
    revised.draft = "Would you please send a copy of the receipt?";
    const complete = await sendConversationTurn(scope, id, input);
    expect(complete.messages.at(-1)).to.include({ draft:revised.draft, replyNeedsRetry:false });
  });

  it("recovers an outstanding draft through a keyed legacy Story retry", async () => {
    const legacy = (await import("../src/services/client-legacy-conversation.service")).default;
    const key = randomUUID(), text = "Please draft a polite request for a receipt.";
    proposed = { connection: "general", reply: "You can ask for a receipt.", edits: [] };
    revised = { reply: "Include the date if you have it.", draft: null };
    assess = data => ({ missingEdits: [], reply: "keep", draft: data.final ? "keep" : "rewrite",
      suggestions: [], correctionRequested:false });
    const first = await legacy.story(scope.workspace, scope.userId, text, undefined, key);
    expect(first.accountMessages.at(-1)).to.include({ draft:null, replyNeedsRetry:true });
    revised.draft = "Please send a copy of the receipt.";
    const retry = await legacy.story(scope.workspace, scope.userId, text, undefined, key);
    expect(retry.messageId).to.equal(first.messageId);
    expect(retry.accountMessages.at(-1)).to.include({ draft:revised.draft, replyNeedsRetry:false });
  });

  it("keeps separately sourced witnesses from one message and accepts equivalent extraction formats once", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const a = "Sol saw the collection.", b = "Jin saw the payment.";
    const witness = (name: string, evidence: string) => ({ ...edit("witnesses", name, evidence), people: [{ name, kind: "witness" }] });
    proposed = { connection: "current", reply: "We can organize the collection and payment separately.",
      edits: [witness("Sol",a),witness("Jin",b)] };
    assess = () => ({ missingEdits: [{ ...witness("Sol",a), extra: "redundant provider metadata" }],
      reply: "keep", draft: "omit", suggestions: [], correctionRequested: false });
    const state = await sendConversationTurn(scope, id, { id: randomUUID(), text: a + " " + b });
    const snapshot = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(snapshot.formFields.witnesses.map(p => p.name)).to.have.members(["Sol","Jin"]);
    expect(state.messages.at(-1)).to.include({ replyNeedsRetry: false });
    expect(state.messages.at(-1)?.text).to.equal((proposed as {reply: string}).reply);
  });

  it("retains a verified filing decision and a requested draft if optional suggestion indices or response metadata vary", async () => {
    await openConversation(scope, id);
    const text = "This is my case. My supplier missed the collection. Help draft a polite enquiry.";
    proposed = { connection: "personal", reply: "Which part of the UK?", edits: [] };
    assess = data => ({ missingEdits: ["editorial comment"], reply: data.final ? "keep" : "rewrite", draft: "keep",
      suggestions: [1, 5, 5], correctionRequested: false, reviewNote: "No need to ask the location",
      ...(!data.final && { filing: { destination: "new", evidence: "This is my case.", passages: text, documentIds: [], duration: "turn" } }) });
    Object.assign(revised, { reply: "Here is wording you can use.", editableDraft: "Please confirm when the collection can take place." });
    delete revised.draft;
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect(result.caseId).to.be.a("string");
    expect(result.messages.at(-1)).to.include({ draft: "Please confirm when the collection can take place.", replyNeedsRetry: false });
    expect(result.messages.at(-1)?.suggestions).to.be.empty;
  });

  it("recovers an unavailable reply on the original turn after the correction commits", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const input = { id: randomUUID(), text: "Correction: the depot was in York. Draft a subject line to request the dispatch log.", language: "en" };
    proposed = { connection: "current", reply: "Which town?", edits: [edit("place", "York", "the depot was in York")] };
    assess = data => ({ missingEdits: [], reply: data.final ? "keep" : "rewrite", draft: "keep", suggestions: [], correctionRequested: true });
    const first = await sendConversationTurn(scope, id, input, caseId);
    expect(first.messages.at(-1)).to.include({ replyNeedsRetry: true, replyUnavailable: true, replyToId: input.id });
    expect((await ClientCaseSvc.load(scope.workspace, caseId)).jurisdiction).to.equal("York");
    // Only the recorded note is shown, and it isn't copied into the case (#926).
    expect(first.messages.at(-1)?.text).to.equal("Your message has been recorded.");
    expect(await prisma.intakeMessage.count({ where: { caseId } })).to.equal(1);
    revised = { reply: "Subject: Request for the dispatch log" };
    const second = await sendConversationTurn(scope, id, { ...input, language: "ko" }, caseId);
    expect(seenContext.language).to.equal("en");
    expect(second.messages.at(-1)).to.include({ replyNeedsRetry: false, replyUnavailable: false, id: first.messages.at(-1)?.id });
    expect(second.messages.at(-1)?.text).to.include(revised.reply).and.include("York");
    expect((await conversationState(scope, id)).messages.at(-1)?.text).to.equal(second.messages.at(-1)?.text);
    expect(await prisma.intakeMessage.count({ where: { caseId } })).to.equal(2);
    expect(await prisma.clientConversationTurn.count({ where: { conversationId: id } })).to.equal(1);
  });

  it("keeps a manual case correction made while the conversation is being reviewed", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    proposed = { connection: "current", reply: "Understood.", edits: [edit("place", "York", "the depot was in York")] };
    stub(model, "getChatWonderSessionId", async () => {
      await prisma.case.update({ where: { id: caseId }, data: { jurisdiction: "Oxford", clientLocationUpdatedAt: new Date() } });
      return "controlled";
    });
    let code: string | undefined;
    try { await sendConversationTurn(scope, id, { id: randomUUID(), text: "Correction: the depot was in York." }); }
    catch (error: any) { code = error.code; }
    expect(code).to.equal("CONVERSATION_CHANGED");
    expect((await ClientCaseSvc.load(scope.workspace, caseId)).jurisdiction).to.equal("Oxford");
    expect(await prisma.intakeMessage.count({ where: { caseId } })).to.equal(0);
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
    assess = () => ({ missingEdits: [], reply: "keep", draft: "omit", suggestions: [], correctionRequested: true });
    review = d => ({ accepted: [0, 1, 2], replacements: [{ edit: 2, claim: d.priorClientFacts.findIndex((p: any) => p.quote === "I paid £12.") }] });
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
    // With no reply, the client sees only the recorded note. The receipt waits for a reply (#926).
    expect(state.messages.at(-1)?.text).to.equal("Your message has been recorded.");
    const turn = await prisma.clientConversationTurn.findFirstOrThrow({ where: { conversationId: id } });
    expect(openIntakeMessage({ content: turn.appliedReceipt! })?.content).to.include("“I want a refund”").and.not.include("opponent").and.not.include("£200");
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
    expect(state.messages.at(-1)?.text).to.include("mensahe mo").and.not.include("kalaban").and.not.include("?");
    expect(state.messages.find(m => m.role === "user")?.text).to.equal(text);
    expect(await CaseQuestionsRepo.find(caseId)).to.equal(null);
  });

  it("preserves the list structure of reviewed preparation advice without reading collected facts back to the user", async () => {
    const caseId = await makeCase();
    await openConversation(scope, id, caseId);
    const request = "How do I organize the records?";
    const text = "I have two emails. I have one invoice. " + request;
    proposed = { connection: "current", reply: "I saved a decision.\n\n1. Keep the original emails.\n2. Keep the invoice.\n\nWrite down who sent each item.", edits: [
      edit("fact", "I have two emails."), edit("fact", "I have one invoice."), edit("fact", "A decision was reached."),
    ] };
    reviewAnswer = data => ({ requestQuote: request, sentences: data.proposedSentences.flatMap((s: string, i: number) =>
      s.includes("Keep ") || s.startsWith("Write down") ? [i] : []) });
    const result = await sendConversationTurn(scope, id, { id: randomUUID(), text });
    expect(result.messages.at(-1)?.text).to.equal("1. Keep the original emails.\n2. Keep the invoice.\n\nWrite down who sent each item.");
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).facts.map(f => f.text))
      .to.have.members(["I have two emails.", "I have one invoice."]);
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
    expect(state.messages.at(-1)?.text).to.equal(answer);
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
    expect(state.messages.at(-1)?.text).to.equal("Your message has been recorded.");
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

  it("orders a pending place correction against destination edits using the database clock when the application clock is ahead or behind", async () => {
    const original = await makeCase(), destination = await makeCase();
    await openConversation(scope, id, original);
    const transaction = prisma.$transaction.bind(prisma);
    let skew = 300_000;
    // Prisma's @default(now()) is normally supplied by its query engine. Emulate that
    // clock on writes where the service relies on the implicit application default.
    stub(prisma, "$transaction", (fn: any, options: any) => typeof fn !== "function" ? transaction(fn, options) :
      transaction(tx => fn(new Proxy(tx, { get(target, key) {
        if (key !== "clientConversationTurn") return Reflect.get(target, key);
        const delegate = target.clientConversationTurn;
        return new Proxy(delegate, { get(model, method) {
          if (method !== "create") return Reflect.get(model, method);
          return (args: {data: Record<string, unknown>}) => delegate.create({ ...args,
            data: { createdAt: new Date(Date.now() + skew), ...args.data } as any });
        } });
      } })), options));
    const sendPlace = async (town: string) => {
      const text = "The incident happened in " + town + ".", turnId = randomUUID();
      proposed = { connection:"separate", reply:"Which case should I use?", edits:[edit("place", town, text)] };
      await sendConversationTurn(scope, id, {id:turnId, text});
      return turnId;
    };
    const older = await sendPlace("Leeds");
    await prisma.case.update({where:{id:destination},data:{jurisdiction:"Cardiff"}});
    await chooseConversationCase(scope, id, older, "existing", destination);
    expect((await ClientCaseSvc.load(scope.workspace, destination)).jurisdiction).to.equal("Cardiff");
    skew = -300_000;
    let moved = false;
    stub(model, "getChatWonderSessionId", async () => {
      if (!moved) {
        moved = true;
        await prisma.case.update({where:{id:destination},data:{jurisdiction:"Newport"}});
      }
      return "controlled";
    });
    const duringReview = await sendPlace("Bath");
    await chooseConversationCase(scope, id, duringReview, "existing", destination);
    expect((await ClientCaseSvc.load(scope.workspace, destination)).jurisdiction).to.equal("Newport");
    const newer = await sendPlace("York");
    await chooseConversationCase(scope, id, newer, "existing", destination);
    expect((await ClientCaseSvc.load(scope.workspace, destination)).jurisdiction).to.equal("York");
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
