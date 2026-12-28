import LegacyConversationSvc from "../src/services/client-legacy-conversation.service";
/** The Questions step's list (ClientQuestionsSvc.start, POST /api/client/cases/:caseId/questions)
 * and its pure half (utils/client-questions-plan.ts). No live Postgres: repositories and services are
 * monkeypatched on their CommonJS module objects, same idiom as test/client-story.spec.ts. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientQuestionsSvc, { recordConversationEdits, stateOf } from "../src/services/client-questions.service";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import CaseAccess from "../src/utils/case-access";
import CaseQuestionsRepo, { CASE_QUESTIONS_PLAN } from "../src/repositories/case-questions.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import IntakeChatSvc from "../src/services/intake-chat.service";
import ConsentRepo from "../src/repositories/consent.repository";
import * as chatWonder from "../src/utils/chatWonder";
import GraphifyClient from "../src/lib/graphify-client";
import * as graphify from "../src/lib/graphify-client";
import * as excerpts from "../src/utils/case-document-excerpts";
import { intakeDocumentContext } from "../src/services/intake-document-context";
import { decryptIntakeField, encryptIntakeField } from "../src/utils/intake-field-crypto";
import {
  MAX_QUESTIONS,
  UK_PLACE_CHIPS,
  buildQuestionsPrompt,
  capQuestions,
  conversationLines,
  openDetails,
  parseQuestionsReply,
  plannedFollowUp,
  fitsLanguage,
  languageOf,
  ukPlaceChipOf,
  ukPlaceQuestion,
  type PlanLanguage,
  type PlannedQuestion,
  type QuestionDetail,
  type QuestionPlan,
} from "../src/utils/client-questions-plan";
import { applyFactEdits, parseTurn, resolveParticipantEdit, type FactEdit } from "../src/utils/client-question-turn";
import { buildIntakePrompt, deriveFormFields, parseIntakeReply } from "../src/utils/client-intake-extract";
import { currentTerms, rewordingOf } from "../src/utils/intake-money";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";

const stashed: (() => void)[] = [];
function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  stashed.push(() => saved.forEach(([k, v]) => ((target as any)[k] = v)));
}

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code };
  }
}

const UK: ClientWorkspace = { id: "org-1", role: "OWNER", tenantCode: "UK" };
const KR: ClientWorkspace = { ...UK, tenantCode: "KR" };

describe("Korean conversation edits", () => {
  const offer = (evidence: string, value: string) => parseTurn(JSON.stringify({
    edits: [{ detail: "status", evidence, value }], reply: "제안 내용을 정리했어요.",
  }), evidence, "ko", "", "", true);

  it("checks won units and equivalent Korean currency notation before saving an edit", () => {
    for (const [stated, same, changed] of [
      ["50만 원", "500,000원", "55만 원"],
      ["1억 2천만 원", "₩120,000,000", "1억 3천만 원"],
      ["오십만 원", "50만원", "오백만 원"],
    ]) {
      expect(offer(`${stated}을 제안했어요.`, `${same} 제안`), stated).to.not.be.null;
      expect(offer(`${stated}을 제안했어요.`, `${changed} 제안`), stated).to.be.null;
    }
  });
});
const CASE_ID = "case-1";
const STORY = "My manager let me go on 3 March with no written notice. They still owe me two months' pay.";

const noPlace = { ukJurisdiction: "England and Wales", outsideUk: false, where: "Leeds" };
const allMissing = ["parties", "witnesses", "typeOfAction", "venue", "timeline", "clientGoals", "relationship", "roleAndTerms", "reasonGiven"];

describe("Client questions", () => {
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("conversation", () => {
    it("reopens the old question plan with a current terms value and the original answer in history", () => {
      const words = "I paid £165, not £150.";
      const plan: QuestionPlan = { version: 2, questions: [], dropped: [], turns: [{
        id: "terms", question: "What was paid?", why: "", answer: words, value: words, messageId: "correction", skipped: false,
      }] };
      const state = stateOf({ status: "DONE", total: 0, plan });
      expect(state.correctedDetails?.terms).to.equal("The speaker reports they paid £165");
      expect(state.history[0]?.answer).to.equal(words);
    });
    it("resolves a nested, sourced town without treating a supervisor as another opponent", () => {
      const words = "I worked for Bay Freight in Seo-gu, Incheon. Jo managed the team.";
      const edits = [
        { field: "where", value: "Incheon", town: "Incheon", evidence: words },
        { detail: "relationship", value: "Jo managed the team.", evidence: "Jo managed the team." },
      ];
      const parse = (town: string) => parseTurn(JSON.stringify({ reply: "When was the pay due?", edits: [{ ...edits[0], town }, edits[1]] }), words, "en", words, words, true);
      expect(parse("Seo-gu, Incheon")?.town).to.equal("Seo-gu, Incheon");
      expect(parse("Incheon")?.edits.map(e => e.detail)).to.deep.equal(["place", "relationship"]);
      expect(parse("Seoul")?.town).to.equal(undefined);
    });
    it("continues the Korean interview when the field review fails, without saving an unsupported edit", async () => {
      const story = "My final wages are unpaid. I want them back.";
      const text = "I worked at Bay Freight in Incheon. Jo managed shifts and Kim was the director.";
      const next = "You worked for Bay Freight in Incheon. When was your final pay due?";
      const parsed = parseIntakeReply(JSON.stringify({ summary: "Unpaid wages" }), [], [])!;
      const intake = { ...parsed, missing: [{ question: "When was your final pay due?" }], formFields: deriveFormFields({ ...parsed, typeOfAction: ["Employment"], venue: null }) };
      const rows = [{ id: "s", role: "user", content: story }, { id: "q", role: "assistant", content: "Where did you work?" }];
      stash(ClientCaseSvc, ["load"]); stash(ClientIntakeSvc, ["get", "scheduleAuto"]); stash(IntakeChatSvc, ["forgetSession"]);
      stash(IntakeChatRepo, ["listByCase", "hasPendingTurn"]); stash(CaseQuestionsRepo, ["find", "saveConversation"]);
      stash(chatWonder, ["getChatWonderSessionId", "callChatWonderRest"]);
      (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, documents: [], parties: [], caseAreas: [] });
      (ClientIntakeSvc as any).get = async () => intake;
      (ClientIntakeSvc as any).scheduleAuto = (IntakeChatSvc as any).forgetSession = async () => {};
      (IntakeChatRepo as any).listByCase = async () => rows;
      (IntakeChatRepo as any).hasPendingTurn = async () => false;
      (CaseQuestionsRepo as any).find = async () => null;
      (CaseQuestionsRepo as any).saveConversation = async (_c: string, _o: string, _u: string, exchange: Parameters<typeof CaseQuestionsRepo.saveConversation>[3]) => {
        expect(exchange.plan).to.equal(undefined);
        rows.push({ id: exchange.messageId, role: "user", content: exchange.text! }, { id: "next", role: "assistant", content: exchange.reply });
        return true;
      };
      (chatWonder as any).getChatWonderSessionId = async () => "session";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        if (prompt.includes("Review only the client-facing prose")) return { response: JSON.stringify({ accepted: false, reason: "Focus on one date.", corrected: { reply: next } }) };
        if (prompt.includes("Write a reply only")) return { response: JSON.stringify({ reply: "When did you quit and when was pay due?" }) };
        return { response: JSON.stringify({ reply: "Your manager owes the wages.", edits: [{ detail: "terms", value: "£6,000", evidence: text }] }) };
      };
      const result = await ClientQuestionsSvc.conversation(KR, "user", CASE_ID, { after: "q", text });
      expect(result.messages?.at(-1)?.text).to.equal(next);
      expect(rows.at(-2)?.content).to.equal(text);
    });
    for (const replyStatus of [null, "DONE"]) {
      it(`applies a later ${replyStatus ? "Interview" : "Story"} correction once without inserting a conversation reply`, async () => {
        const old = "£360 withheld", text = "I checked the statement. It was £385, not £360.";
        const rows = [{ id: "old", role: "user", content: old }, { id: "reply", role: "assistant", content: "Understood.", parentMessageId: "old" },
          { id: "latest", role: "user", content: text, replyStatus }, ...(replyStatus ? [{ id: "assistant", role: "assistant", content: "I understand.", parentMessageId: "latest" }] : [])];
        let plan: QuestionPlan = { version: 2, questions: [], dropped: [], turns: [{ id: "conversation", messageId: "old", question: "", why: "", answer: old, skipped: false, edits: [{ detail: "terms", value: old }] }] };
        const parsed = parseIntakeReply(JSON.stringify({ summary: old }), [], [])!;
        const intake = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: "York" }) };
        stash(IntakeChatRepo, ["listByCase"]); stash(CaseQuestionsRepo, ["find", "saveReviewed"]); stash(ClientCaseSvc, ["workspaceFor", "load"]);
        stash(ClientIntakeSvc, ["get"]); stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]);
        (IntakeChatRepo as any).listByCase = async () => rows;
        (ClientCaseSvc as any).workspaceFor = async () => UK;
        (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, documents: [] });
        (ClientIntakeSvc as any).get = async () => applyFactEdits(structuredClone(intake) as any, plan.turns!);
        (CaseQuestionsRepo as any).find = async () => ({ plan: structuredClone(plan), updatedAt: new Date(1) });
        (CaseQuestionsRepo as any).saveReviewed = async (_id: string, _org: string, _seen: Date, updated: QuestionPlan) => { plan = updated; return true; };
        const replies = [JSON.stringify({ reply: "Updated to £385.", edits: [{ detail: "terms", value: text, evidence: text, replace: { before: "£360", after: "£385" } }] }), JSON.stringify({ accepted: true })];
        (chatWonder as any).getChatWonderSessionId = async () => "session";
        (chatWonder as any).callChatWonderRest = async () => ({ response: replies.shift() });
        expect(await ClientQuestionsSvc.reviewSavedMessages(CASE_ID, "user", "latest", plan)).to.equal(true);
        expect(await ClientQuestionsSvc.reviewSavedMessages(CASE_ID, "user", "latest", plan)).to.equal(false);
        expect(plan.turns?.map(t => t.messageId)).to.deep.equal(["old", "latest"]);
        expect(plan.turns?.at(-1)?.edits?.[0]).to.include({ value: "£385 withheld", evidence: text });
        expect(plan.turns?.at(-1)?.answer).to.equal(text);
        const file = await ClientIntakeSvc.get(UK, CASE_ID);
        expect(file.formFields.roleAndTerms.map(t => t.text)).to.deep.equal(["£385 withheld"]);
      });
    }

    it("keeps document evidence when the graph is disabled, down or belongs to another case", async () => {
      stash(GraphifyClient, ["caseGraph"]); stash(graphify, ["graphifyEnabled"]); stash(excerpts, ["buildFactExcerptPack"]);
      const ready = [{ id: "doc", name: "계약서.txt" }];
      let enabled = false, calls = 0;
      (graphify as any).graphifyEnabled = () => enabled;
      (excerpts as any).buildFactExcerptPack = async () => ({ text: "[doc p.2] Signed in Busan." });
      (GraphifyClient as any).caseGraph = async () => {
        if (++calls === 1) throw Error("index offline");
        return { attributes: { caseId: "different" }, edges: [], nodes: [{ key: "doc", attributes: { entities: [{ type: "PERSON", name: "Unrelated person" }] } }] };
      };
      for (const mode of ["chat", "extraction", "chat"] as const) {
        const context = await intakeDocumentContext(CASE_ID, ready, mode);
        expect(context).to.include("[D1 p.2] Signed in Busan.").and.not.include("Unrelated person");
        enabled = true;
      }
      expect(calls).to.equal(2);
    });

    it("puts the text of a document attached to a chat message ahead of the case-wide excerpts", async () => {
      stash(GraphifyClient, ["caseGraph"]); stash(graphify, ["graphifyEnabled"]); stash(excerpts, ["buildFactExcerptPack", "attachedDocumentText"]);
      const ready = [{ id: "ledger", name: "ledger.pdf" }, { id: "shot", name: "texts.png" }];
      (graphify as any).graphifyEnabled = () => false;
      // The pack fills its budget with the ledger, as on a big case, and never reaches the screenshot.
      (excerpts as any).buildFactExcerptPack = async () => ({ text: "[ledger] Rent paid.\n".repeat(2_000) });
      const asked: string[][] = [];
      (excerpts as any).attachedDocumentText = async (docs: { id: string }[]) => {
        asked.push(docs.map(d => d.id));
        return "[shot]\nThe deposit stays with me until you pay the cleaning.";
      };
      const chat = await intakeDocumentContext(CASE_ID, ready, "chat", ["shot", "not-on-this-case"]);
      expect(asked).to.deep.equal([["shot"]]);
      expect(chat).to.include("Attached to this message: D2. Their text:\n[D2]\nThe deposit stays with me");
      expect(chat.indexOf("The deposit stays")).to.be.lessThan(chat.indexOf("[D1] Rent paid."));
      // Without an attachment, and in extraction mode, nothing changes.
      expect(await intakeDocumentContext(CASE_ID, ready, "chat")).not.to.include("Attached to this message");
      expect(await intakeDocumentContext(CASE_ID, ready, "extraction", ["shot"])).not.to.include("Attached to this message");
      expect(asked).to.have.length(1);
    });

    it("preserves a witness when a separate clause excludes that person from a payment", () => {
      const evidence = "Jan witnessed the delivery. The payment went to Vera, not Morgan.";
      const update = resolveParticipantEdit({ detail: "witnesses", evidence, value: "Jan",
        people: [{ name: "Jan", kind: "witness" }] }, [{ name: "Morgan", kind: "witness", role: "witness" }]);
      expect(update.value).to.equal("Morgan, Jan");
      expect(update.replace).to.be.undefined;
    });

    it("applies a reviewed literal replacement only to its prior claim even within one source message", () => {
      const room = "I paid 82 for the room.", chairs = "I rented 82 chairs.";
      const raw = parseIntakeReply(JSON.stringify({ facts: [room, chairs].map(text => ({ text, sources: ["M1"] })), roleAndTerms: [
        {text: room, sources:["M1"]}, {text: chairs, sources:["M1"]},
      ] }), [], [{ id: "old", role: "user", text: room + " " + chairs, at: new Date() }])!;
      const file = { ...raw, formFields: deriveFormFields({ ...raw, typeOfAction: [], venue: null }) };
      file.missing = [{id:"chairs",question:"When were the 82 chairs returned?",why:"Identify the return date."}];
      const evidence = "The room cost 86, not 82.";
      const change: FactEdit = { detail: "terms", evidence, value: evidence, replace: {before:"82", after:"86"}, previous:{messageId:"old", quote:room} };
      const updated = applyFactEdits(file as any, [{ id: "turn", messageId: "current", answer: evidence, skipped: false, question: "", why: "", edits: [change] }]);
      expect(updated.facts.map(f => f.text)).to.have.members([room.replace("82", "86"), chairs]);
      expect(updated.formFields.roleAndTerms.map(f => f.text)).to.have.members([evidence, chairs]);
      expect(updated.missing[0]?.question).to.include("82 chairs");
      const q = { id:"reasonGiven", detail:"reasonGiven", question:"Which venue issued the 82 chairs?", why:"Confirm the inventory.",
        status:"OPEN", answer:null, chips:[], followUps:{} } as const;
      const plan: QuestionPlan = { version:2, questions:[{...q, chips:[]},
        { ...q, id:"terms", detail:"terms", chips:[], question:"When did you pay 82 for the room?" }], dropped:[] };
      recordConversationEdits(plan, UK, evidence, "current", [change]);
      expect(plan.questions[0].question).to.include("82 chairs");
      expect(plan.questions[1].question).to.include("86 for the room");
    });
    it("distinguishes a name replacement from adding an opponent or assigning an existing person another role", () => {
      const participants = ["North Ltd", "East Ltd"].map(name => ({ name, role: "employer", kind: "opponent" as const }));
      const addition: FactEdit = { detail: "otherSide", value: "West Ltd", evidence: "West Ltd was also involved.", people: [{ name: "West Ltd", kind: "opponent" }] };
      expect(resolveParticipantEdit(addition, participants).value).to.equal("North Ltd, East Ltd, West Ltd");
      const rename = resolveParticipantEdit({ ...addition, evidence: "I used the wrong name. The company is West Ltd.", replace: { before: "North Ltd", after: "West Ltd" } }, participants);
      expect(rename.value).to.equal("East Ltd, West Ltd");
      expect(rename.people).to.deep.include({ name: "North Ltd", kind: "unknown" });
      const early = resolveParticipantEdit({ ...addition, evidence: "It is West Ltd, not North Ltd.",
        replace: { before: "North Ltd", after: "West Ltd" } }, []);
      expect(early.replace).to.deep.equal({ before: "North Ltd", after: "West Ltd" });
      expect(early.people).to.deep.include({ name: "North Ltd", kind: "unknown" });
      expect(parseTurn(JSON.stringify({ reply: "Мы исправили название.", edits: [] }), "Please correct it.", "en", "", "", true)).to.equal(null);
      const roleChange = resolveParticipantEdit({ ...addition, people: [...addition.people!, { name: "North Ltd", kind: "witness" }] }, participants);
      expect(roleChange.value).to.equal("East Ltd, West Ltd");
      expect(roleChange.replace).to.be.undefined;
    });

    it("reopens an old conversation with the same opponents as the case file", async () => {
      stash(ClientCaseSvc, ["load"]); stash(ClientIntakeSvc, ["get"]);
      stash(IntakeChatRepo, ["listByCase"]); stash(CaseQuestionsRepo, ["find"]);
      (ClientCaseSvc as any).load = async () => ({});
      (IntakeChatRepo as any).listByCase = async () => [{ id: "client", role: "user", content: "I corrected the employer's name." }];
      (CaseQuestionsRepo as any).find = async () => ({ plan: { questions: [], turns: [{ id: "conversation", edits: [
        { detail: "otherSide", value: "North Ltd, West Ltd", people: [{ name: "West Ltd", kind: "opponent" }] },
      ] }] } });
      for (const names of [["West Ltd"], []]) {
        (ClientIntakeSvc as any).get = async () => ({ formFields: { opponents: names.map(name => ({ name })) } });
        const state = await ClientQuestionsSvc.read(UK, "case-1", true);
        expect(state?.correctedDetails?.otherSide).to.equal(names.join(", "));
      }
    });

    it("saves a known speaker's disavowal even if the model twice returns unusable JSON", async () => {
      const text = "I'm Morgan. I am not the other side.";
      const story = "Morgan and Gray Ltd are on the other side.";
      const parsed = parseIntakeReply(JSON.stringify({ people: ["Morgan", "Gray Ltd"].map(name => ({ name, kind: "opponent", sources: ["M1"] })) }),
        [], [{ id: "opening", role: "user", text: story, at: new Date() }])!;
      const intake = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: "York" }) };
      const rows = [{ id: "opening", role: "user", content: story }, { id: "previous", role: "assistant", content: "What happened?" }];
      let plan: QuestionPlan | undefined;
      stash(ClientCaseSvc, ["load"]); stash(ClientIntakeSvc, ["get", "scheduleAuto"]); stash(LlmUsageRepo, ["sumCostUsd"]);
      stash(IntakeChatRepo, ["listByCase", "hasPendingTurn"]); stash(CaseQuestionsRepo, ["find", "saveConversation"]);
      stash(chatWonder, ["getChatWonderSessionId", "callChatWonderRest"]); stash(IntakeChatSvc, ["forgetSession"]);
      (ClientCaseSvc as any).load = async () => ({ jurisdiction: "York", documents: [] });
      (ClientIntakeSvc as any).get = async () => applyFactEdits(structuredClone(intake) as any, plan?.turns ?? []);
      (ClientIntakeSvc as any).scheduleAuto = (IntakeChatSvc as any).forgetSession = async () => {};
      (LlmUsageRepo as any).sumCostUsd = async () => 0;
      (IntakeChatRepo as any).listByCase = async () => rows;
      (IntakeChatRepo as any).hasPendingTurn = async () => false;
      (CaseQuestionsRepo as any).find = async () => plan ? { plan } : null;
      (CaseQuestionsRepo as any).saveConversation = async (_c: string, _o: string, _u: string, exchange: Parameters<typeof CaseQuestionsRepo.saveConversation>[3]) => {
        plan = exchange.plan;
        rows.push({ id: exchange.messageId, role: "user", content: text }, { id: "receipt", role: "assistant", content: exchange.reply });
        return true;
      };
      (chatWonder as any).getChatWonderSessionId = async () => "session";
      (chatWonder as any).callChatWonderRest = async () => ({ response: "invalid" });
      const result = await ClientQuestionsSvc.conversation(UK, "user", CASE_ID, { after: "previous", text });
      expect(result.correctedDetails?.otherSide).to.equal("Gray Ltd");
      expect(result.messages?.at(-1)?.text).to.include("removed Morgan");
      expect(result.current).to.be.null;
      expect((await ClientIntakeSvc.get(UK, CASE_ID)).formFields.venue).to.equal("York");
    });

    it("recovers a sourced role correction split across two JSON objects and rejects an ambiguous attachment", () => {
      const text = "I'm Morgan. I am not the other side.";
      const known = "Morgan and Gray Ltd";
      const change = { detail: "otherSide", value: "Gray Ltd", evidence: text };
      const roles = { people: [{ name: "Morgan", kind: "client" }, { name: "Gray Ltd", kind: "opponent" }] };
      const read = (edits: unknown[]) => parseTurn(JSON.stringify({ edits, reply: "I have corrected your role." }), text, "en", known, known, true);
      expect(read([change, roles])?.edits[0]?.people).to.deep.equal(roles.people);
      expect(read([change, { ...change, detail: "witnesses" }, roles])).to.be.null;
      expect(read([change, { people: [{ name: "Invented", kind: "opponent" }] }])).to.be.null;
    });

    it("keeps an accepted rename when a later extraction lists the old spelling as a contact", () => {
      const text = "Landlord: Mina Vale, not Mina Reyes.";
      const people = [{ name: "Mina Reyes", kind: "other", role: "contact", sources: ["M1"] }];
      const parsed = parseIntakeReply(JSON.stringify({ people }), [], [{ id: "story", role: "user", text: "My landlord is Mina Reyes.", at: new Date() }])!;
      const file = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) };
      const edit = { detail: "otherSide" as const, value: "Mina Vale", evidence: text, replace: { before: "Mina Reyes", after: "Mina Vale" },
        people: [{ name: "Mina Vale", kind: "opponent" as const }, { name: "Mina Reyes", kind: "unknown" as const }] };
      const result = applyFactEdits(file as any, [{ id: "turn", messageId: "correction", answer: text, skipped: false, question: "", why: "", edits: [edit] }]);
      expect(result.people.map(p => p.name)).to.deep.equal(["Mina Vale"]);
    });

    describe("case-file wording (#879)", () => {
      const story = "I paid a £1,200 deposit. He kept £300 for cleaning and a scuffed wall. The flat was clean and the scuff was there when I moved in.";
      const correction = "he actually kept £340, not £300.";
      const messages = [
        { id: "story", role: "user" as const, text: story, at: new Date(1) },
        { id: "fix", role: "user" as const, text: correction, at: new Date(2) },
      ];

      it("shows a third-person fact while keeping the client's exact clause for citations and corrections", () => {
        const parsed = parseIntakeReply(JSON.stringify({
          accountDetails: [
            { kind: "actualPayment", text: "I paid a £1,200 deposit.", display: "The client paid a £1,200 deposit.", sources: ["M1"] },
            { kind: "laterDevelopment", text: "the scuff was there when I moved in", display: "The client says the scuff was there when they moved in.", sources: ["M1"] },
            // An amount nobody stated is never shown: the exact clause is shown instead.
            { kind: "amountInDispute", text: "He kept £300 for cleaning and a scuffed wall.", display: "The landlord kept £3,000.", sources: ["M1"] },
          ],
          reasonGiven: [{ text: "cleaning and a scuffed wall", display: "The landlord cited cleaning and a scuffed wall.", sources: ["M1"] }],
        }), [], messages)!;
        expect(parsed.roleAndTerms.map(i => [i.text, i.display])).to.deep.equal([
          ["I paid a £1,200 deposit.", "The client paid a £1,200 deposit."],
          ["He kept £300 for cleaning and a scuffed wall.", undefined],
        ]);
        expect(parsed.currentStatus.map(i => i.display)).to.deep.equal(["The client says the scuff was there when they moved in."]);
        expect(parsed.reasonGiven[0]!.display).to.equal("The landlord cited cleaning and a scuffed wall.");
      });

      it("corrects the shown wording with the clause, and keeps a reading's own wording for a correction it already read", () => {
        const kept = { kind: "amountInDispute", text: "He kept £300 for cleaning and a scuffed wall.", display: "The landlord kept £300 for cleaning and a scuffed wall.", sources: ["M1"] };
        const edit = { detail: "terms" as const, value: "he actually kept £340", evidence: correction, replace: { before: "£300", after: "£340" } };
        const turns = [{ id: "fix", messageId: "fix", answer: correction, skipped: false, question: "", why: "", edits: [edit] }];
        const order = new Map(messages.map((m, i) => [m.id, i]));
        const fileOf = (accountDetails: unknown[], reasonGiven: unknown[] = []) => {
          const parsed = parseIntakeReply(JSON.stringify({ accountDetails, reasonGiven }), [], messages)!;
          return { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) };
        };
        // A stale reading: the edit stands in, and the old amount is replaced in the shown wording too.
        const stale = applyFactEdits(fileOf([kept]) as any, turns, order);
        // The cited quote keeps the client's own words; only the shown wording changes.
        expect(JSON.stringify(stale.formFields.roleAndTerms.map(i => i.display ?? i.text))).to.not.include("£300");
        // A reading written with the correction already has the worded fact: it is shown as it is, once.
        const reason = { text: "cleaning and a scuffed wall", display: "The landlord cited cleaning and a scuffed wall.", sources: ["M1", "M2"] };
        const read = applyFactEdits(fileOf([{ kind: "amountInDispute", text: "he actually kept £340, not £300", display: "The landlord kept £340 of the deposit.", sources: ["M2"] }],
          [reason, { ...reason, text: "for cleaning and a scuffed wall" }]) as any,
          [{ ...turns[0]!, edits: [edit, { detail: "reasonGiven" as const, value: "cleaning and a scuffed wall", evidence: correction }] }], order);
        expect(read.formFields.roleAndTerms.map(i => i.display ?? i.text)).to.deep.equal(["The landlord kept £340 of the deposit."]);
        // Seen live: the rest of the reading's field stays. An edit's value stood for the whole field.
        const paid = { kind: "actualPayment", text: "I paid a £1,200 deposit.", display: "The client paid a £1,200 deposit.", sources: ["M1"] };
        const whole = applyFactEdits(fileOf([paid, { kind: "amountInDispute", text: "he actually kept £340, not £300", display: "The landlord kept £340 of the deposit.", sources: ["M2"] }]) as any, turns, order);
        expect(whole.formFields.roleAndTerms.map(i => i.display ?? i.text)).to.deep.equal(["The client paid a £1,200 deposit.", "The landlord kept £340 of the deposit."]);
        expect(read.formFields.reasonGiven.map(i => i.display ?? i.text)).to.deep.equal(["The landlord cited cleaning and a scuffed wall."]);
      });

      it("keeps what came of an offer in its shown wording when the quote is completed from the sentence", () => {
        // Seen live: the outcome item was folded into the completed offer, and its wording was lost.
        const text = "He offered to return £200 by email but never paid it.";
        const status = (details: unknown[]) => parseIntakeReply(JSON.stringify({ accountDetails: details }), [],
          [{ id: "u1", role: "user", text: `My landlord kept £300. ${text}`, at: new Date(1) }])!.currentStatus.map(i => [i.text, i.display]);
        const offer = { kind: "offer", text: "He offered to return £200 by email", display: "Mr Hartley offered to return £200 by email.", sources: ["M1"] };
        expect(status([offer, { kind: "laterDevelopment", text: "but never paid it.", display: "Mr Hartley never paid the offered £200.", sources: ["M1"] }]))
          .to.deep.equal([[text, "Mr Hartley offered to return £200 by email. Mr Hartley never paid the offered £200."]]);
        // With no wording for the outcome, the completed quote is shown rather than half the fact.
        expect(status([offer])).to.deep.equal([[text, undefined]]);
      });

      it("names the client's language for the reading instead of leaving the model to guess", () => {
        // Seen live: with "the client's language" alone, a small model wrote an English account's facts in Spanish.
        const prompt = (text: string, tenantCode: string) => buildIntakePrompt({ tenantCode, parties: [], documents: [], documentExcerpts: "", today: "2026-12-16",
          caseDetails: { title: "Deposit", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null },
          messages: [{ id: "u1", role: "user", text, at: new Date(1) }] });
        expect(prompt("I paid a £1,200 deposit.", "UK")).to.include("in English, whatever language the client or the documents use");
        expect(prompt("보증금 1,200만 원을 냈어요.", "KR")).to.include("in Korean, whatever language the client or the documents use");
      });

      it("renames someone in the shown wording even when the quoted clause only says \"he\"", () => {
        // Seen live: "He offered to return £200" was shown as "Mr Hartley offered to return £200" after the rename.
        const parsed = parseIntakeReply(JSON.stringify({
          people: [{ name: "Mr Hartley", role: "landlord", kind: "opponent", sources: ["M1"] }],
          accountDetails: [{ kind: "offer", text: "He offered to return £200 by email but never paid it.", display: "Mr Hartley offered to return £200 by email but never paid it.", sources: ["M1"] }],
        }), [], [{ id: "story", role: "user", text: "My landlord Mr Hartley kept £300. He offered to return £200 by email but never paid it.", at: new Date(1) },
          { id: "fix", role: "user", text: "His name is Mr Hartwell, not Mr Hartley.", at: new Date(2) }])!;
        const file = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) };
        const edit = { detail: "otherSide" as const, value: "Mr Hartwell", evidence: "His name is Mr Hartwell, not Mr Hartley.", replace: { before: "Mr Hartley", after: "Mr Hartwell" },
          people: [{ name: "Mr Hartwell", kind: "opponent" as const }, { name: "Mr Hartley", kind: "unknown" as const }] };
        const result = applyFactEdits(file as any, [{ id: "fix", messageId: "fix", answer: edit.evidence, skipped: false, question: "", why: "", edits: [edit] }], new Map([["story", 0], ["fix", 1]]));
        expect(result.formFields.currentStatus?.map(i => [i.text, i.display])).to.deep.equal([
          ["He offered to return £200 by email but never paid it.", "Mr Hartwell offered to return £200 by email but never paid it."]]);
      });

      it("applies every correction in one message, not only the first (retest 2026-12-16: an old case exported the withdrawn £90)", () => {
        const at = (id: string, text: string) => ({ id, text, sources: [{ kind: "CLIENT" as const, messageId: id, documentId: null, documentName: null, page: null }] });
        const terms = currentTerms([at("m1", "The repair estimate was £210."), at("m2", "The hire fee was £90."),
          at("m3", "The repair estimate was £240, not £210. The hire fee was £75, not £90.")], new Map([["m1", 0], ["m2", 1], ["m3", 2]]));
        const shown = terms.map(t => t.text).join(" | ");
        expect(shown).to.include("£240").and.include("£75");
        expect(shown).to.not.match(/£90|£210/);
      });

      it("refuses a reworded fact that drops the amount, loses a negation or turns a payment around (retest 2026-12-16)", () => {
        const probes = [
          { source: "I paid a £180 deposit.", omitted: "The client paid a deposit.", reversed: "The client received £180.", control: "The client paid a £180 deposit." },
          { source: "저는 24만 원을 지급하지 않았습니다.", omitted: "의뢰인이 지급하지 않았다.", reversed: "의뢰인이 24만 원을 지급했다.", control: "의뢰인은 24만 원을 지급하지 않았다." },
          { source: "Hindi ko pa nababayaran ang ₱8,500.", omitted: "Hindi pa nagbabayad ang kliyente.", reversed: "Nagbayad na ang kliyente ng ₱8,500.", control: "Hindi pa nababayaran ng kliyente ang ₱8,500." },
        ];
        for (const { source, omitted, reversed, control } of probes) {
          expect(rewordingOf(control, source), control).to.equal(control);
          expect(rewordingOf(omitted, source), omitted).to.equal(undefined);
          expect(rewordingOf(reversed, source), reversed).to.equal(undefined);
        }
        // A correction's retracted figure may go, and the sentence around a short clause still sources amounts.
        expect(rewordingOf("The repair estimate is £240.", "the repair estimate was £240, not £210.")).to.equal("The repair estimate is £240.");
        expect(rewordingOf("Mr Hartley never paid the offered £200.", "but never paid it.", "He offered to return £200 by email but never paid it."))
          .to.equal("Mr Hartley never paid the offered £200.");
      });

      it("records an interview answer as a case fact, never one with an amount the client didn't give", () => {
        const reply = (value: string) => JSON.stringify({ answer: "The receipt doesn't name a scheme, so I can't tell.", value, edits: [], reply: null });
        const text = "The receipt doesn't name a scheme, so I can't tell.";
        expect(parseTurn(reply("The client does not know which deposit scheme was used."), text, "en", "")?.value)
          .to.equal("The client does not know which deposit scheme was used.");
        expect(parseTurn(reply("The deposit of £900 was not protected."), text, "en", "")?.value).to.equal(undefined);
      });
    });

    it("drops every earlier spelling after a chain of renames, even when a fresh extraction cites a later correction for it", () => {
      // #878: Hartley -> Hartwell -> Hartwood -> Hartfield. The fresh reading lists the first spelling and
      // cites the later corrections that mention it. A correction only reintroduces someone it gives a role.
      const messages = [
        { id: "story", role: "user" as const, text: "My landlord Mr Hartley kept £300 of my £1,200 deposit.", at: new Date(1) },
        { id: "c1", role: "user" as const, text: "Sorry, his name is Mr Hartwell, not Mr Hartley.", at: new Date(2) },
        { id: "c2", role: "user" as const, text: "Actually it's Mr Hartwood, not Mr Hartwell.", at: new Date(3) },
        { id: "c3", role: "user" as const, text: "My mistake, it's Mr Hartfield, not Mr Hartwood.", at: new Date(4) },
      ];
      const rename = (messageId: string, before: string, after: string) => ({ id: messageId, messageId, answer: "", question: "", why: "", skipped: false,
        edits: [{ detail: "otherSide" as const, value: `Mr ${after}`, evidence: messages.find(m => m.id === messageId)!.text, replace: { before, after },
          people: [{ name: `Mr ${after}`, kind: "opponent" as const }, { name: `Mr ${before}`, kind: "unknown" as const }] }] });
      const turns = [rename("c1", "Hartley", "Hartwell"), rename("c2", "Hartwell", "Hartwood"), rename("c3", "Hartwood", "Hartfield")];
      const order = new Map(messages.map((m, i) => [m.id, i]));
      for (const old of [{ role: "unknown", kind: "unknown", sources: ["M1", "M3"] }, { role: "landlord", kind: "opponent", sources: ["M1", "M4"] }]) {
        const people = [{ name: "Mr Hartfield", role: "landlord", kind: "opponent", sources: ["M1", "M4"] }, { name: "Mr Hartley", ...old }];
        const parsed = parseIntakeReply(JSON.stringify({ people }), [], messages)!;
        const file = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) };
        const result = applyFactEdits(file as any, turns, order);
        expect(result.people.map(p => p.name)).to.deep.equal(["Mr Hartfield"]);
        expect(result.formFields.parties.map(p => p.name)).to.deep.equal(["Mr Hartfield"]);
      }
      // A later message that gives the old name a role of its own still brings that person back.
      const back = { id: "back", role: "user" as const, text: "Mr Hartley is the letting agent, he is also on the other side.", at: new Date(5) };
      const people = [{ name: "Mr Hartfield", role: "landlord", kind: "opponent", sources: ["M1"] }, { name: "Mr Hartley", role: "letting agent", kind: "opponent", sources: ["M5"] }];
      const parsed = parseIntakeReply(JSON.stringify({ people }), [], [...messages, back])!;
      const file = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: null }) };
      const result = applyFactEdits(file as any, turns, new Map([...messages, back].map((m, i) => [m.id, i])));
      expect(result.people.map(p => p.name)).to.have.members(["Mr Hartfield", "Mr Hartley"]);
    });

    for (const [oldName, newName, evidence] of [
      ["Oak Ltd", "Elm Ltd", "My employer is Elm Ltd, not Oak Ltd."],
      ["문해솔", "김도윤", "집주인 이름은 문해솔이 아니라 김도윤이에요."],
      ["Lina", "Rosa", "Si Rosa ang may-ari, hindi si Lina."],
    ]) {
      it(`replays the saved role change for ${newName} without removing an unrelated opponent`, () => {
        const people = [oldName!, "River Co"].map((name) => ({ name, kind: "opponent", sources: ["M1"] }));
        const parsed = parseIntakeReply(JSON.stringify({ people }), [], [{ id: "story", role: "user", text: people.map(p => p.name).join(", "), at: new Date() }])!;
        const relationship = [{ id: "relationship", text: oldName!, sources: parsed.people[0]!.sources }];
        const intake = { ...parsed, formFields: deriveFormFields({ ...parsed, relationship, typeOfAction: [], venue: null }) };
        // Previously saved conversations unioned the two names in value and frequently
        // omitted the superseded name from the model's participant changes.
        const edits = [{ detail: "otherSide" as const, value: [oldName, "River Co", newName].join(", "), evidence: evidence!, people: [{ name: newName!, kind: "opponent" as const }] }];
        const corrected = applyFactEdits(intake as any, [{ id: "conversation", messageId: "update", answer: evidence!, question: "", why: "", skipped: false, edits }]);
        expect(corrected.formFields.opponents?.map(p => p.name)).to.deep.equal(["River Co", newName]);
        expect(corrected.formFields.relationship.map(item => item.text)).to.deep.equal([newName]);
      });
    }

    it("reads the opening account, handles an interruption and a correction, and resumes without replaying either", async () => {
      const story = "Hello, I'm Mika. My employer Vale Ltd in Bristol held back £620. I want my wages.";
      const parsed = parseIntakeReply(JSON.stringify({
        people: [{ name: "Mika", role: "employee", kind: "client", sources: ["M1"] }, { name: "Vale Ltd", role: "employer", kind: "opponent", sources: ["M1"] }],
        goals: [{ text: "Recover unpaid wages", sources: ["M1"] }], roleAndTerms: [{ text: "My employer Vale Ltd in Bristol held back £620.", sources: ["M1"] }],
      }), [], [{ id: "opening", role: "user", text: story, at: new Date() }])!;
      const intake = { ...parsed, formFields: deriveFormFields({ ...parsed, typeOfAction: [], venue: "Bristol" }) };
      const rows: { id: string; role: string; content: string; suggestions?: string[] }[] = [{ id: "opening", role: "user", content: story }];
      let plan: QuestionPlan | undefined;
      const response = (reply: string, edits: unknown[] = []) => JSON.stringify({ answer: null, reply, edits });
      const text = "They offered £200. Can I add the payslip tomorrow?";
      const correction = "Correction: £520 was withheld. Please pause here.";
      const outputs = [
        JSON.stringify({ reply: "I’ve noted the wages Vale Ltd held back in Bristol. When was the pay due?", suggestions: ["I need to check the date", "Last Tuesday", "I need to check the date"] }),
        JSON.stringify({ accepted: true }),
        response("Yes, you can add it later.", [{ detail: "goal", value: "Recover unpaid wages and accept £200.", evidence: "They offered £200." }]),
        JSON.stringify({ accepted: false, reason: "The offer is a status update. The client never said they accepted it or changed their goal." }),
        response("Yes, you can add the payslip later. I’ve recorded their offer. Have they paid any of it?", [{ detail: "status", value: "Vale Ltd offered £200.", evidence: "They offered £200." }]),
        JSON.stringify({ accepted: true }),
        response("I have corrected it.", [{ detail: "otherSide", value: "Mika", people: [{ name: "Mika", kind: "opponent" }], evidence: "Please pause here." }]),
        response("I've updated the withheld amount to £520. We can pause here.", [{ detail: "terms", value: "£520 withheld", evidence: "£520 was withheld", replace: { before: "£620", after: "£520" } }]),
        JSON.stringify({ accepted: true, endReason: "paused" }),
      ];
      const prompts: string[] = [];
      stash(ClientCaseSvc, ["load"]); stash(ClientIntakeSvc, ["get", "scheduleAuto"]);
      stash(IntakeChatRepo, ["listByCase", "hasPendingTurn"]); stash(CaseQuestionsRepo, ["find", "saveConversation"]);
      stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]); stash(IntakeChatSvc, ["forgetSession"]); stash(LlmUsageRepo, ["sumCostUsd"]);
      const documents = [{ id: "doc-a", name: "letter.txt", ragStatus: "READY", extractionRevision: "v1" },
        { id: "doc-b", name: "copy.txt", ragStatus: "READY", extractionRevision: "v2" }];
      stash(GraphifyClient, ["caseGraph"]); stash(graphify, ["graphifyEnabled"]); stash(excerpts, ["buildFactExcerptPack"]);
      (graphify as any).graphifyEnabled = () => true;
      (GraphifyClient as any).caseGraph = async (caseId: string) => {
        expect(caseId).to.equal(CASE_ID);
        return { attributes: { caseId }, nodes: documents.map(d => ({ key: d.id, attributes: { extractionRevision: d.extractionRevision } })), edges: [
          { source: "doc-a", target: "doc-b", attributes: { kind: "VERSION_OF" } },
          { source: "doc-a", target: "archived", attributes: { kind: "SHARES_ENTITY" } },
        ] };
      };
      (excerpts as any).buildFactExcerptPack = async () => ({ text: "[doc-a p.1] Wage statement reference W21." });
      (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, jurisdiction: null, ukJurisdiction: null, documents });
      (ClientIntakeSvc as any).get = async () => applyFactEdits(structuredClone(intake) as any, plan?.turns ?? []);
      (ClientIntakeSvc as any).scheduleAuto = (IntakeChatSvc as any).forgetSession = async () => {};
      (IntakeChatRepo as any).listByCase = async () => structuredClone(rows);
      (IntakeChatRepo as any).hasPendingTurn = async () => false;
      (LlmUsageRepo as any).sumCostUsd = async () => 0;
      (CaseQuestionsRepo as any).find = async () => plan ? { plan: structuredClone(plan), updatedAt: new Date(1) } : null;
      (CaseQuestionsRepo as any).saveConversation = async (_id: string, _org: string, _user: string, exchange: Parameters<typeof CaseQuestionsRepo.saveConversation>[3]) => {
        expect(exchange.after).to.equal(rows.at(-1)?.id);
        if (exchange.text) rows.push({ id: exchange.messageId, role: "user", content: exchange.text });
        rows.push({ id: `reply-${rows.length}`, role: "assistant", content: exchange.reply, suggestions: exchange.suggestions });
        if (exchange.plan) plan = structuredClone(exchange.plan);
        return true;
      };
      (chatWonder as any).getChatWonderSessionId = async () => "session";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        prompts.push(prompt);
        return { response: outputs.shift() };
      };
      const open = () => ClientQuestionsSvc.conversation(UK, "user", CASE_ID);
      const send = (after: string, text: string) => ClientQuestionsSvc.conversation(UK, "user", CASE_ID, { after, text });
      const first = await open();
      expect(first.messages?.map((m) => m.text)).to.deep.equal([story, "I’ve noted the wages Vale Ltd held back in Bristol. When was the pay due?"]);
      expect(prompts[0]).to.include("opening message").and.include(story).and.include('"opponents":["Vale Ltd"]').and.include("Recover unpaid wages");
      expect(prompts[0]).to.include('"townNamedInStory":"Bristol"').and.not.include('"outstandingBasics"');
      expect(prompts[0]).to.include("Wage statement reference W21").and.include("VERSION_OF").and.not.include("SHARES_ENTITY");
      expect(first.messages?.at(-1)?.suggestions).to.deep.equal(["I need to check the date"]);
      const cursor = first.messages!.at(-1)!.id;
      const mixed = await send(cursor, text);
      expect(mixed.correctedDetails).to.deep.equal({ status: "Vale Ltd offered £200." });
      expect(await send(cursor, text)).to.deep.equal(mixed);
      expect(await errorOf(send(cursor, "Some other message"))).to.deep.equal({ status: 409, code: "QUESTION_NOT_CURRENT" });
      const paused = await send(mixed.messages!.at(-1)!.id, correction);
      expect(outputs).to.be.empty;
      expect(paused.messages?.at(-1)?.text).to.equal("I've updated the withheld amount to £520. We can pause here.");
      expect(paused.messages?.at(-1)?.suggestions).to.deep.equal([]);
      expect(paused.current).to.be.null;
      expect(paused.correctedDetails).to.deep.equal({ status: "Vale Ltd offered £200.", terms: "£520 withheld" });
      expect(prompts.at(-1)).to.include("Vale Ltd offered £200.").and.include(text);
      expect(await open()).to.deep.equal(paused);
      expect(rows).to.have.length(6);
    });

    it("offers a reply to the outstanding detail without starting a second interview", () => {
      const sample = (reply: string, labels: string[], language: "en" | "ko" | "tl") =>
        parseTurn(JSON.stringify({ reply, suggestions: labels }), "", language, "", "", true, true)?.suggestions;
      expect(sample("What date and time does that message show?", ["Where could I check the date if the chat view does not show it?",
        "6 November 2026", "I need to check the date"], "en")).to.deep.equal(["I need to check the date"]);
      expect(sample("정확한 날짜가 언제였나요?", ["어디서 확인하나요?", "날짜를 확인해 볼게요"], "ko")).to.deep.equal(["날짜를 확인해 볼게요"]);
      expect(sample("Kailan mo ito natanggap?", ["Saan ko makikita ang petsa", "Titingnan ko muna ang petsa"], "tl"))
        .to.deep.equal(["Titingnan ko muna ang petsa"]);
    });

    it("treats choosing to check a detail as conversation rather than evidence", async () => {
      const choice = "I need to check the date";
      const draft = { reply: "Of course.", edits: [{ detail: "status", value: "A date is disputed.", evidence: choice }], answer: null };
      expect(parseTurn(JSON.stringify(draft), choice, "en", "", "", true)?.edits).to.deep.equal([]);

      stash(IntakeChatRepo, ["listByCase"]);
      (IntakeChatRepo as any).listByCase = async () => [
        { id: "1", role: "user", content: "A delivery was delayed." },
        { id: "2", role: "assistant", content: "When was it due?", suggestions: [choice] },
        { id: "3", role: "user", content: choice },
      ];
      const source = await (ClientIntakeSvc as any).conversationOf({ id: "case" });
      expect(source.messages.map((m: { text: string }) => m.text)).not.to.include(choice);
      expect(source.latestMessageId).to.equal("3");
    });
    it("offers verbatim choices and drops unoffered answers and guessed amounts", () => {
      const read = (options: string[]) => parseTurn(JSON.stringify({ reply: "Did they contact you by email or by phone?", options,
        suggestions: ["Was the deduction £399?", "Where could I check the date?"] }), "My landlord contacted me.", "en", "", "", true, true)?.suggestions;
      expect(read(["email", "by phone"])).to.deep.equal(["email", "by phone"]);
      expect(read(["post", "by phone"])).to.deep.equal([]);
    });

    it("uses alternatives in the question when the provider sends none and removes redundant deferrals", () => {
      const read = (reply: string, suggestions: string[]) =>
        parseTurn(JSON.stringify({ reply, options: [], suggestions }), "", "en", "", "", true, true)?.suggestions;
      expect(read("Did they contact you by email or by phone?", [])).to.deep.equal(["by email", "by phone"]);
      expect(read("Did you send it by post or by courier?", ["I need to check first"])).to.deep.equal(["by post", "by courier"]);
      expect(read("What date does the message show?", ["I need to check first", "I need to check the date"]))
        .to.deep.equal(["I need to check the date"]);
    });

    it("offers binary answers only to a single yes/no question and never supplies a made-up numeric menu", () => {
      const read = (reply: string, options: string[], source = "", language: "en" | "ko" | "tl" = "en") =>
        parseTurn(JSON.stringify({ reply, options }), source, language, "", "", true, true)?.suggestions;
      expect(read("Has any money been returned?", ["Yes", "No"])).to.deep.equal(["Yes", "No"]);
      expect(read("What date was it?", ["Yes", "No"])).to.deep.equal(["I need to check the date"]);
      expect(read("May natanggap ka na bang bayad?", ["Oo", "Hindi"], "Wala pa.", "tl")).to.deep.equal(["Oo", "Hindi"]);
      expect(read("보증금을 돌려받았나요?", ["네", "아니요"], "계약이 끝났어요.", "ko")).to.deep.equal(["네", "아니요"]);
      expect(read("Was it 6 November or 9 November?", ["6 November", "9 November"], "I have a receipt.")).to.deep.equal([]);
      expect(read("Was it 6 November or 9 November?", ["6 November", "9 November"], "One says 6 November, the other 9 November."))
        .to.deep.equal(["6 November", "9 November"]);
      expect(read("How did email, phone affect the agreement?", ["email", "phone"])).to.deep.equal([]);
    });

    it("rejects an invented amount even when the model supplies a quote from the message", () => {
      const text = "They offered £210.";
      const raw = JSON.stringify({ reply: "I recorded the offer.", answer: null, edits: [{ detail: "status", value: "They offered £2,100.", evidence: text }] });
      expect(parseTurn(raw, text, "en", "", "", true)).to.be.null;
    });

    it("uses only the reply when the opening file has already been read, even if the model repeats a wrong edit", () => {
      const raw = JSON.stringify({ reply: "I’ve noted the dispute with the landlord in Leeds.", edits: [{ detail: "otherSide", value: "the tenant" }] });
      expect(parseTurn(raw, "I'm the tenant.", "en", "", "", true, true)?.edits).to.deep.equal([]);
    });

    it("saves a supported edit when a model repeats the assistant reply in a legacy field or suggests a derived question", () => {
      const text = "They offered £210.";
      const reply = "I’ve recorded their offer.";
      const raw = JSON.stringify({ reply, answer: reply, edits: [{ detail: "status", value: text, evidence: text }, { detail: "possibleNextDetails", value: "Upload proof?" }] });
      const parsed = parseTurn(raw, text, "en", "", "", true);
      expect(parsed?.answer).to.be.null;
      expect(parsed?.edits.map((edit) => edit.detail)).to.deep.equal(["status"]);
    });
  });

  describe("openDetails", () => {
    it("asks place first on a UK case with no part of the UK, and what the client wants last", () => {
      const details = openDetails({ tenantCode: "UK", place: { ukJurisdiction: null, outsideUk: false, where: null }, missing: allMissing, unmetReadiness: [] });
      expect(details[0]).to.equal("place");
      expect(details.at(-1)).to.equal("goal");
    });

    it("doesn't ask place once the UK case has its part of the UK, or says it's outside the UK", () => {
      expect(openDetails({ tenantCode: "UK", place: noPlace, missing: [], unmetReadiness: [] })).to.not.include("place");
      expect(openDetails({ tenantCode: "UK", place: { ukJurisdiction: null, outsideUk: true, where: null }, missing: [], unmetReadiness: [] })).to.not.include("place");
    });

    it("asks a KR case only for its town", () => {
      expect(openDetails({ tenantCode: "KR", place: { ukJurisdiction: null, outsideUk: false, where: null }, missing: [], unmetReadiness: [] })).to.deep.equal(["place"]);
      expect(openDetails({ tenantCode: "KR", place: { ukJurisdiction: null, outsideUk: false, where: "Seoul" }, missing: [], unmetReadiness: [] })).to.deep.equal([]);
    });

    it("maps the intake's missing fields and the unmet readiness points onto the details", () => {
      const details = openDetails({ tenantCode: "UK", place: noPlace, missing: ["roleAndTerms", "witnesses"], unmetReadiness: ["otherSide", "goal"] });
      expect(details).to.deep.equal(["otherSide", "terms", "witnesses", "goal"]);
    });

    it("asks where things stand until the readiness check has said otherwise", () => {
      expect(openDetails({ tenantCode: "UK", place: noPlace, missing: [], unmetReadiness: null })).to.deep.equal(["status"]);
      expect(openDetails({ tenantCode: "UK", place: noPlace, missing: [], unmetReadiness: [] })).to.deep.equal([]);
    });

    it("skips the generic status question when the story already reports what happened next", () => {
      for (const tenantCode of ["UK", "KR", "PH"] as const) {
        for (const unmetReadiness of [null, ["status"]]) {
          expect(openDetails({ tenantCode, place: noPlace, missing: [], knownStatus: true, unmetReadiness })).not.to.include("status");
        }
      }
    });
  });

  describe("capQuestions", () => {
    it("keeps at most six, place first and the goal last", () => {
      const all: QuestionDetail[] = ["place", "otherSide", "relationship", "terms", "reasonGiven", "status", "witnesses", "goal"];
      const kept = capQuestions(all.map((detail) => ({ detail }))).map((q) => q.detail);
      expect(kept).to.have.length(MAX_QUESTIONS);
      expect(kept[0]).to.equal("place");
      expect(kept.at(-1)).to.equal("goal");
      expect(kept).to.deep.equal(["place", "otherSide", "relationship", "terms", "reasonGiven", "goal"]);
    });
  });

  describe("parseQuestionsReply", () => {
    const parse = (obj: unknown, details: QuestionDetail[], tenantCode: "UK" | "KR" = "UK", language: PlanLanguage = "en") =>
      parseQuestionsReply(JSON.stringify(obj), { details, tenantCode, language });

    it("keeps the asked-for details in the fixed order, whatever order they came in", () => {
      const parsed = parse(
        {
          questions: [
            { detail: "goal", question: "What would you like to happen?", why: "It tells your lawyer what to ask for.", chips: ["Get paid", "My job back"] },
            { detail: "terms", question: "What was your job, and your pay?", why: "It sets what you're owed.", chips: ["Under £20,000"] },
            { detail: "made-up", question: "Anything else?", why: "", chips: [] },
            { detail: "terms", question: "A second terms question", why: "", chips: [] },
          ],
        },
        ["terms", "goal"],
      )!;
      expect(parsed.questions.map((q) => q.detail)).to.deep.equal(["terms", "goal"]);
      expect(parsed.questions[0]).to.include({ id: "terms", question: "What was your job, and your pay?", status: "OPEN", answer: null });
    });

    it("gives a question with no usable chips the app's own, so every question has some", () => {
      const parsed = parse({ questions: [{ detail: "status", question: "Have you heard from them since?", why: "", chips: "not a list" }] }, ["status"])!;
      expect(parsed.questions[0]!.question).to.equal("Have you heard from them since?");
      expect(parsed.questions[0]!.chips).to.deep.equal(["No contact since", "They replied", "I complained in writing", "I've started a claim"]);
    });

    it("replaces a question written in the wrong language with the app's own, chips and all", () => {
      // What Chat Wonder wrote for an English story on the KR site.
      const parsed = parse(
        {
          questions: [
            { detail: "otherSide", question: "對方是誰?", why: "律師需要確定問題的對象。", chips: ["公司", "房東"], followUps: { 公司: { question: "q", why: "", chips: [] } } },
            { detail: "terms", question: "What was your job, and your pay?", why: "It sets what you're owed.", chips: ["仁川", "Under ₩2M a month"] },
          ],
        },
        ["otherSide", "terms"],
        "KR",
      )!;
      expect(parsed.questions[0]).to.deep.include({ question: "Who is the problem with?", why: "Your lawyer needs to know who the other side is.", followUps: {} });
      expect(parsed.questions[0]!.chips).to.deep.equal(["My employer", "My landlord", "A business or shop", "A person"]);
      // Its English wording stays; fewer than two chips left in English means the app's won amounts.
      expect(parsed.questions[1]).to.deep.include({ question: "What was your job, and your pay?" });
      expect(parsed.questions[1]!.chips).to.deep.equal(["Under ₩2M a month", "₩2M – ₩3.5M a month", "₩3.5M – ₩5M a month", "Over ₩5M a month"]);
    });

    it("keeps a Korean story's questions in Korean", () => {
      const parsed = parse(
        { questions: [{ detail: "goal", question: "What would you like to happen?", why: "", chips: ["Get paid"] }, { detail: "witnesses", question: "본 사람이 있나요?", why: "증언해 줄 수 있어요.", chips: ["네", "아니요", "Maybe"] }] },
        ["witnesses", "goal"],
        "KR",
        "ko",
      )!;
      expect(parsed.questions.map((q) => q.question)).to.deep.equal(["본 사람이 있나요?", "어떻게 되기를 원하세요?"]);
      expect(parsed.questions[0]!.chips).to.deep.equal(["네", "아니요"]);
      expect(parsed.questions[1]!.chips).to.deep.equal(["받을 돈을 받고 싶어요", "일자리나 집을 되찾고 싶어요", "사과나 시정을 원해요", "선택지를 알고 싶어요"]);
    });

    it("drops a follow-up written in the wrong language", () => {
      const parsed = parse(
        {
          questions: [
            {
              detail: "witnesses", question: "Did anyone see it?", why: "", chips: ["Yes, co-workers", "No, just us"],
              followUps: { "Yes, co-workers": { question: "他們叫什麼名字?", why: "", chips: [] }, "*": { question: "When was that?", why: "", chips: ["Last week", "Last month"] } },
            },
          ],
        },
        ["witnesses"],
      )!;
      expect(Object.keys(parsed.questions[0]!.followUps)).to.deep.equal(["*"]);
    });

    it("keeps at most four short, different chips", () => {
      const parsed = parse(
        { questions: [{ detail: "goal", question: "What would you like?", why: "", chips: ["Get paid", "get paid", "x".repeat(41), "My job back", "Both", "Not sure yet", "Something else"] }] },
        ["goal"],
      )!;
      expect(parsed.questions[0]!.chips).to.deep.equal(["Get paid", "My job back", "Both", "Not sure yet"]);
    });

    it("keeps a follow-up only when it hangs off one of the question's chips, or any answer", () => {
      const parsed = parse(
        {
          questions: [
            {
              detail: "witnesses",
              question: "Did anyone see it happen?",
              why: "",
              chips: ["Yes, co-workers", "No, just us"],
              followUps: {
                "Yes, co-workers": { question: "What are their names?", why: "Your lawyer may ask them.", chips: ["I'll add names later"] },
                "Not a chip": { question: "Dropped?", why: "", chips: [] },
                "*": { question: "Anything else about it?", why: "", chips: [] },
              },
            },
          ],
        },
        ["witnesses"],
      )!;
      expect(Object.keys(parsed.questions[0]!.followUps)).to.deep.equal(["Yes, co-workers", "*"]);
    });

    it("keeps the AI's place chips on KR's place question, in the story's language, but never a follow-up", () => {
      const parsed = parse(
        { questions: [{ detail: "place", question: "어느 지역에서 있었던 일인가요?", why: "가까운 변호사를 찾는 데 도움이 됩니다.", chips: ["인천", "서울", "仁川"], followUps: { 인천: { question: "q", why: "", chips: [] } } }] },
        ["place"],
        "KR",
        "ko",
      )!;
      expect(parsed.questions[0]!.chips).to.deep.equal(["인천", "서울"]);
      expect(parsed.questions[0]!.followUps).to.deep.equal({});
    });

    it("keeps the AI's reasons for dropping a detail, only for details it was asked about", () => {
      const parsed = parse({ questions: [], dropped: [{ detail: "reasonGiven", because: "The story says no reason was given." }, { detail: "goal", because: "x" }] }, ["reasonGiven"])!;
      expect(parsed.questions).to.deep.equal([]);
      expect(parsed.dropped).to.deep.equal([{ detail: "reasonGiven", because: "The story says no reason was given." }]);
    });

    it("is null when nothing came of it", () => {
      expect(parseQuestionsReply("not json", { details: ["goal"], tenantCode: "UK" })).to.equal(null);
      expect(parse({ questions: [{ detail: "goal", question: "" }] }, ["goal"])).to.equal(null);
    });
  });

  describe("buildQuestionsPrompt", () => {
    it("lists only the details asked for, with the site's currency, and the whole story", () => {
      const longStory = `${"Something that matters happened. ".repeat(80)}The end.`;
      const prompt = buildQuestionsPrompt({
        tenantCode: "KR",
        details: ["terms", "goal"],
        caseDetails: "Known case details: …",
        conversation: conversationLines([
          { role: "user", content: longStory },
          { role: "assistant", content: "Thanks." },
          { role: "user", content: "y".repeat(3000) },
        ]),
        today: "2026-03-05",
        language: "ko",
      });
      expect(prompt).to.include("- terms:");
      expect(prompt).to.include("won (₩)");
      expect(prompt).to.include("- goal:");
      expect(prompt).to.not.include("- witnesses:");
      expect(prompt).to.include(longStory.trim());
      expect(prompt).to.not.include("y".repeat(1501));
      expect(prompt).to.include("in Korean only");
      expect(prompt).to.include("must not predict an outcome");
    });
  });

  describe("start()", () => {
    let caseRow: any;
    let intake: any;
    let stored: any;
    let claims: number;
    let released: number;
    let saved: any[];
    let prompts: string[];
    let places: { town: string; region: string | null }[];
    let refreshes: string[];
    let aiReply: unknown;
    let aiFails: boolean;

    beforeEach(() => {
      stash(ClientCaseSvc, ["load", "prepareChanges"]);
      stash(CaseAccess, ["assertCanEdit"]);
      stash(ClientCaseRepo, ["fillStoryPlace"]);
      stash(ClientIntakeSvc, ["get", "scheduleAuto"]);
      stash(CaseQuestionsRepo, ["find", "claim", "save", "release", "revise"]);
      stash(IntakeChatRepo, ["listByCase"]);
      stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]);

      caseRow = { id: CASE_ID, caseName: "My manager let me go", ukJurisdiction: null, outsideUk: false, jurisdiction: null, clientSide: null, notes: null, parties: [] };
      intake = {
        status: "READY",
        formFields: { missing: ["roleAndTerms", "witnesses", "clientGoals"], typeOfAction: ["Employment"] },
        completeness: { ready: false, criteria: [{ key: "status", label: "", met: true }] },
      };
      stored = null;
      claims = 0;
      released = 0;
      saved = [];
      places = [];
      refreshes = [];
      (ClientIntakeSvc as any).scheduleAuto = async (_caseId: string, _userId: string, reason: string) => { refreshes.push(reason); };
      (CaseAccess as any).assertCanEdit = async () => {};
      (ClientCaseSvc as any).prepareChanges = async () => ({});
      (ClientCaseRepo as any).fillStoryPlace = async (_row: unknown, _org: string, town: string, region: string | null) => {
        places.push({ town, region });
        return true;
      };
      (CaseQuestionsRepo as any).revise = async (_id: string, _seen: Date, change: unknown) => {
        Object.assign(stored, change);
        return true;
      };
      prompts = [];
      aiFails = false;
      aiReply = {
        questions: [
          { detail: "terms", question: "What was your job, and your pay?", why: "It sets what you're owed.", chips: ["Under £20,000", "£20,000 – 30,000"] },
          { detail: "witnesses", question: "Did anyone see it happen?", why: "They can back you up.", chips: ["Yes", "No"] },
          { detail: "goal", question: "What would you like to happen?", why: "It tells your lawyer what to ask for.", chips: ["Get paid"] },
        ],
      };

      (ClientCaseSvc as any).load = async (ws: ClientWorkspace, caseId: string) => {
        if (caseId !== CASE_ID || ws.id !== UK.id) throw Object.assign(new Error("Case not found"), { statusCode: 404 });
        return caseRow;
      };
      (ClientIntakeSvc as any).get = async () => intake;
      (CaseQuestionsRepo as any).find = async () => stored;
      (CaseQuestionsRepo as any).claim = async () => {
        claims += 1;
        if (stored) return false;
        stored = { caseId: CASE_ID, status: "PLANNING", total: 0, plan: null, updatedAt: new Date() };
        return true;
      };
      (CaseQuestionsRepo as any).save = async (_id: string, data: any) => {
        saved.push(data);
        stored = { caseId: CASE_ID, ...data, updatedAt: new Date() };
      };
      (CaseQuestionsRepo as any).release = async () => {
        released += 1;
        if (stored?.status === "PLANNING") stored = null;
      };
      (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: STORY }];
      (chatWonder as any).getChatWonderSessionId = async () => "s1";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        prompts.push(prompt);
        if (aiFails) throw new Error("Chat Wonder down");
        if (prompt.startsWith("The client updated their account")) return { response: JSON.stringify({ covered: [] }) };
        return { response: JSON.stringify(aiReply) };
      };
    });

    it("writes the list once: the UK place question first (the app's own), then the AI's, and shows the first", async () => {
      const state = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);

      expect(prompts).to.have.length(1);
      // The AI is asked for the open details except the UK's place, which the app writes.
      expect(prompts[0]).to.include("- terms:");
      expect(prompts[0]).to.not.include("- place:");
      expect(saved[0].status).to.equal("OPEN");
      expect(saved[0].total).to.equal(4);
      expect(saved[0].plan.questions.map((q: any) => q.detail)).to.deep.equal(["place", "terms", "witnesses", "goal"]);
      expect(state).to.deep.include({ status: "OPEN", total: 4, answered: 0, skipped: 0, history: [] });
      expect(state.current).to.deep.include({ id: "place", detail: "place", question: "Which part of the UK did this happen in?" });
      expect(state.current!.chips).to.deep.equal([...UK_PLACE_CHIPS]);
    });

    it("doesn't ask what the client wants when they wrote it on the case form", async () => {
      intake.formFields.clientGoals = [{ id: "g", text: "My job back", sources: [{ kind: "CASE_DETAILS", messageId: null, documentId: null, documentName: null, page: null, noteRevision: "r" }] }];
      await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(prompts[0]).to.include("- terms:").and.not.include("- goal:");
    });

    it("uses the incident town from the opening story without asking the client for it again", async () => {
      const story = "I'm Priya. My landlord, Mr Whitfield, is keeping £1,120 of my £1,450 deposit after I moved out of 14 Alder Court in Leeds on 12 March 2026. He gave no invoices.";
      (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: story }];
      intake.formFields.incidentTown = { text: "Leeds", ukJurisdiction: "England and Wales", sources: [{ kind: "CLIENT", messageId: "m1" }] };
      const state = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(state.current?.detail).to.equal("terms");
      expect(saved[0].plan.questions.map((q: any) => q.detail)).not.to.include("place");
      expect(places).to.deep.equal([{ town: "Leeds", region: "England and Wales" }]);
      expect(state.history).to.deep.equal([]);
    });

    it("uses the town in the tenancy address when the initial extraction misses it", async () => {
      const story = "I'm Priya. My landlord, Mr Whitfield, is keeping £1,120 of my £1,450 deposit after I moved out of 14 Alder Court in Leeds on 12 March 2026. He gave no invoices.";
      (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: story }];
      intake.generatedAt = "2026-12-07T07:00:00.000Z";
      intake.formFields.incidentTown = null;
      const planReply = aiReply;
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        prompts.push(prompt);
        return { response: JSON.stringify(prompt.includes("Extract the location") ? {
          incidentTown: [{ text: "Leeds", sources: ["M1"], ukJurisdiction: "England and Wales" }],
        } : planReply) };
      };
      const state = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(state.current?.id).to.equal("terms");
      expect(places).to.deep.equal([{ town: "Leeds", region: "England and Wales" }]);
      expect(prompts[0]).to.include(story);
    });

    for (const [story, town] of [
      ["대구에서 교통사고가 났습니다.", "대구"],
      ["The goods were delivered damaged at our shop in Gwangju.", "Gwangju"],
    ]) {
      it(`recovers ${town} from the opening KR story on an existing plan`, async () => {
        await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
        // A saved plan from before town recovery was available outside the UK.
        stored.plan.questions.unshift({ ...ukPlaceQuestion(), question: "Which city or area?", chips: [], followUps: {} });
        intake.generatedAt = new Date().toISOString();
        intake.formFields.incidentTown = null;
        (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: story }];
        aiReply = { incidentTown: [{ text: town, sources: ["M1"], ukJurisdiction: "Scotland" }] };
        const state = await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
        expect(places).to.deep.equal([{ town, region: null }]);
        expect(state.current?.detail).not.to.equal("place");
        expect(state.history).to.deep.equal([]);
        expect(await ClientQuestionsSvc.start(KR, "user-1", CASE_ID)).to.deep.equal(state);
      });
    }

    it("repairs a saved location question from the original story without duplicating turns or calling again", async () => {
      await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      stored.plan.version = 1;
      intake.generatedAt = new Date().toISOString();
      (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: "I live in London. The accident happened at work in Stirling." }];
      aiReply = { incidentTown: [{ text: "Stirling", sources: ["M1"], ukJurisdiction: "Scotland" }] };
      const repaired = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(places).to.deep.equal([{ town: "Stirling", region: "Scotland" }]);
      expect(repaired).to.deep.include({ total: 3, answered: 0, history: [] });
      expect(repaired.current?.id).to.equal("terms");
      expect(await ClientQuestionsSvc.start(UK, "user-1", CASE_ID)).to.deep.equal(repaired);
      expect(prompts.filter((p) => p.startsWith("[intake file] Extract the location"))).to.have.length(1);
      expect(refreshes).to.deep.equal(["case-details"]);
    });

    it("recognizes a place supplied in an updated story while the region question is still open", async () => {
      intake.generatedAt = "2026-09-10T12:00:00.000Z";
      intake.formFields.incidentTown = null;
      expect((await ClientQuestionsSvc.start(UK, "user-1", CASE_ID)).current?.id).to.equal("place");
      intake.generatedAt = "2026-09-10T13:00:00.000Z";
      intake.formFields.incidentTown = { text: "Belfast", ukJurisdiction: "Northern Ireland", sources: [{ kind: "CLIENT", messageId: "m2" }] };
      expect((await ClientQuestionsSvc.start(UK, "user-1", CASE_ID)).current?.id).to.equal("terms");
      expect(places).to.deep.equal([{ town: "Belfast", region: "Northern Ireland" }]);
    });

    it("keeps an uncertain region open, carries forward the known town, and preserves a conflicting saved location", async () => {
      intake.formFields.incidentTown = { text: "Newport", ukJurisdiction: null, sources: [{ kind: "CLIENT", messageId: "m1" }] };
      expect((await ClientQuestionsSvc.start(UK, "user-1", CASE_ID)).current?.question).to.include("Newport");
      expect(places).to.deep.equal([{ town: "Newport", region: null }]);
      stored = null;
      caseRow.jurisdiction = "Edinburgh";
      caseRow.ukJurisdiction = "Scotland";
      intake.completeness.criteria = [{ key: "place", met: false }];
      expect((await ClientQuestionsSvc.start(UK, "user-1", CASE_ID)).current?.id).to.equal("terms");
      expect(places).to.have.length(1);
    });

    it("retries planning if someone edited the case while the story location was being saved", async () => {
      intake.formFields.incidentTown = { text: "Glasgow", ukJurisdiction: "Scotland", sources: [{ kind: "CLIENT", messageId: "m1" }] };
      (ClientCaseRepo as any).fillStoryPlace = async () => false;
      expect(await errorOf(ClientQuestionsSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 409, code: "QUESTIONS_PREPARING" });
      expect(stored).to.equal(null);
    });

    it("comes back to the same list without writing it again", async () => {
      await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      const again = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(prompts).to.have.length(1);
      expect(again.total).to.equal(4);
      expect(again.current!.id).to.equal("place");
    });

    it("reconciles a saved non-location question against a later story correction, once and without a fictional chat turn", async () => {
      caseRow.jurisdiction = "Incheon";
      intake.generatedAt = "2026-12-01T10:00:00Z";
      await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      intake.generatedAt = "2026-12-01T11:00:00Z";
      (IntakeChatRepo as any).listByCase = async () => [
        { id: "m1", role: "assistant", content: "Did a manager see you?" },
        { id: "m2", role: "user", content: "I worked as a driver for ₩3 million per month." },
      ];
      let reviews = 0;
      (chatWonder as any).callChatWonderRest = async () => {
        reviews++;
        return { response: JSON.stringify({ covered: [
          { id: "terms", quote: "a driver for ₩3 million per month" },
          { id: "witnesses", quote: "a manager" },
        ] }) };
      };
      const state = await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      expect(state.history).to.deep.equal([]);
      expect(state.answered).to.equal(1);
      expect(state.correctedDetails?.terms).to.equal("a driver for ₩3 million per month");
      expect(state.current?.id).to.equal("witnesses");
      expect(await ClientQuestionsSvc.start(KR, "user-1", CASE_ID)).to.deep.equal(state);
      expect(reviews).to.equal(1);
    });

    it("has nothing to ask when the story covered it all, without calling the AI", async () => {
      caseRow.ukJurisdiction = "England and Wales";
      intake.formFields.missing = [];
      const state = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(prompts).to.have.length(0);
      expect(state).to.deep.equal({ status: "DONE", total: 0, answered: 0, skipped: 0, current: null, history: [] });
    });

    it("drops what the AI found answered, and asks a KR case for its town in the app's own words, in the story's language", async () => {
      intake.formFields.missing = ["reasonGiven"];
      aiReply = {
        questions: [{ detail: "place", question: "Where did this happen in Incheon?", why: "The lawyer needs to know the specific location to understand jurisdiction.", chips: ["Incheon"] }],
        dropped: [{ detail: "reasonGiven", because: "The story says no reason was given." }],
      };
      const state = await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      expect(prompts[0]).to.include("- place:");
      expect(state.total).to.equal(1);
      // The app's wording, the AI's places to tap.
      expect(state.current).to.deep.include({ detail: "place", question: "Which city or area did this happen in?", why: "It helps find a lawyer near you.", chips: ["Incheon"] });
      expect(saved[0].plan.dropped).to.deep.equal([{ detail: "reasonGiven", because: "The story says no reason was given." }]);

      // A story told in Korean gets the question in Korean; with no places from the AI, the largest areas.
      stored = null;
      aiReply = { questions: [{ detail: "place", question: "어디였나요?", why: "", chips: [] }] };
      (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: "3월 3일에 팀장님이 그만 나오라고 했습니다." }];
      const korean = await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      expect(korean.current).to.deep.include({ question: "어느 도시나 지역에서 있었던 일인가요?", why: "가까운 변호사를 찾는 데 도움이 됩니다.", chips: ["서울", "경기도", "부산", "인천"] });
    });

    it("gives an English KR story's town question the largest areas when the AI suggests no places", async () => {
      intake.formFields.missing = [];
      intake.completeness = { ready: false, criteria: [] };
      aiReply = { questions: [{ detail: "place", question: "Where?", why: "", chips: [] }] };
      const state = await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      expect(state.current!.chips).to.deep.equal(["Seoul", "Gyeonggi-do", "Busan", "Incheon"]);
    });

    it("tells the AI to drop the town when the story names it, and never to use legal terms", async () => {
      await ClientQuestionsSvc.start(KR, "user-1", CASE_ID);
      expect(prompts[0]).to.include("if it does, drop this detail");
      expect(prompts[0]).to.include("never use legal terms (such as jurisdiction");
    });

    it("waits while the story is still being read (409 INTAKE_RUNNING), writing nothing", async () => {
      intake.status = "RUNNING";
      expect(await errorOf(ClientQuestionsSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 409, code: "INTAKE_RUNNING" });
      expect(claims).to.equal(0);
    });

    it("asks a second start to wait while the list is being written (409 QUESTIONS_PREPARING)", async () => {
      stored = { caseId: CASE_ID, status: "PLANNING", total: 0, plan: null, updatedAt: new Date() };
      expect(await errorOf(ClientQuestionsSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 409, code: "QUESTIONS_PREPARING" });
      expect(prompts).to.have.length(0);
    });

    it("writes the list again when an earlier attempt was abandoned", async () => {
      stored = { caseId: CASE_ID, status: "PLANNING", total: 0, plan: null, updatedAt: new Date(Date.now() - 10 * 60 * 1000) };
      const state = await ClientQuestionsSvc.start(UK, "user-1", CASE_ID);
      expect(released).to.equal(1);
      expect(state.total).to.equal(4);
    });

    it("saves nothing when the list can't be written (502), so the next start tries again", async () => {
      aiFails = true;
      expect(await errorOf(ClientQuestionsSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 502, code: "QUESTIONS_FAILED" });
      expect(stored).to.equal(null);
      expect(saved).to.deep.equal([]);

      aiFails = false;
      aiReply = "not json";
      expect(await errorOf(ClientQuestionsSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 502, code: "QUESTIONS_FAILED" });
      expect(stored).to.equal(null);
    });

    it("opens PH questions and 404s for another client's case", async () => {
      expect((await ClientQuestionsSvc.start({ ...UK, tenantCode: "PH" }, "user-1", CASE_ID)).status).to.equal("OPEN");
      expect((await errorOf(ClientQuestionsSvc.start({ ...UK, id: "org-2" }, "user-1", CASE_ID)))?.status).to.equal(404);
    });
  });

  describe("read()", () => {
    beforeEach(() => {
      stash(ClientCaseSvc, ["load"]);
      stash(CaseQuestionsRepo, ["find"]);
      (ClientCaseSvc as any).load = async (ws: ClientWorkspace) => {
        if (ws.id !== UK.id) throw Object.assign(new Error("Case not found"), { statusCode: 404 });
        return { id: CASE_ID };
      };
    });

    it("shows where the questions are, without writing a list", async () => {
      (CaseQuestionsRepo as any).find = async () => ({
        caseId: CASE_ID, status: "OPEN", total: 1, updatedAt: new Date(),
        plan: { version: 1, dropped: [], questions: [{ id: "goal", detail: "goal", question: "What would you like?", why: "", chips: [], followUps: {}, status: "OPEN", answer: null }] },
      });
      const state = await ClientQuestionsSvc.read(UK, CASE_ID);
      expect(state).to.deep.include({ status: "OPEN", total: 1, answered: 0 });
    });

    it("is null with no list, or one still being written, and 404s for another client's case", async () => {
      (CaseQuestionsRepo as any).find = async () => null;
      expect(await ClientQuestionsSvc.read(UK, CASE_ID)).to.equal(null);
      (CaseQuestionsRepo as any).find = async () => ({ caseId: CASE_ID, status: "PLANNING", total: 0, plan: null, updatedAt: new Date() });
      expect(await ClientQuestionsSvc.read(UK, CASE_ID)).to.equal(null);
      expect((await errorOf(ClientQuestionsSvc.read({ ...UK, id: "org-2" }, CASE_ID)))?.status).to.equal(404);
    });
  });

  describe("stateOf", () => {
    it("counts answered and skipped questions, shows the next open one, and redraws the thread", () => {
      const q = (detail: QuestionDetail, status: "OPEN" | "ANSWERED" | "SKIPPED", answer: string | null = null) => ({
        id: detail, detail, question: `${detail}?`, why: "", chips: [], followUps: {}, status, answer,
      });
      const state = stateOf({
        status: "OPEN",
        total: 3,
        plan: { version: 1, dropped: [], questions: [q("place", "ANSWERED", "Scotland"), q("terms", "SKIPPED"), q("goal", "OPEN")] },
      });
      expect(state).to.deep.include({ status: "OPEN", total: 3, answered: 1, skipped: 1 });
      expect(state.current!.id).to.equal("goal");
      expect(state.history).to.deep.equal([
        { id: "place", question: "place?", why: "", answer: "Scotland", skipped: false },
        { id: "terms", question: "terms?", why: "", answer: null, skipped: true },
      ]);
    });
  });

  describe("storage", () => {
    it("seals the list under its own label when encryption is on", () => {
      const cfg = { enabled: true, key: "07".repeat(32) };
      const sealed = encryptIntakeField(JSON.stringify({ questions: ["What was your pay?"] }), CASE_QUESTIONS_PLAN, cfg);
      expect(sealed).to.not.include("What was your pay?");
      expect(decryptIntakeField(sealed, CASE_QUESTIONS_PLAN, cfg)).to.include("What was your pay?");
      // A value sealed for another column never opens here.
      expect(decryptIntakeField(sealed, "IntakeMessage.content", cfg)).to.equal(null);
    });
  });

  describe("matching answers", () => {
    it("reads a typed UK place as its part of the UK, only when it names one", () => {
      expect(ukPlaceChipOf("scotland")).to.equal("Scotland");
      expect(ukPlaceChipOf("I live in Glasgow")).to.equal("Scotland");
      expect(ukPlaceChipOf("It was in London")).to.equal("England and Wales");
      expect(ukPlaceChipOf("Belfast")).to.equal("Northern Ireland");
      // "Outside the UK" is no longer a choice: abroad names no part of the UK.
      expect(ukPlaceChipOf("I was working abroad")).to.equal(null);
      expect(ukPlaceChipOf("Outside the UK")).to.equal(null);
      expect(ukPlaceChipOf("New South Wales")).to.equal(null);
      expect(ukPlaceChipOf("I moved from Glasgow to London")).to.equal(null);
      expect(ukPlaceChipOf("Not sure")).to.equal(null);
    });

    it("finds the chip an answer is, and the follow-up the list gave it", () => {
      const witnesses = {
        id: "witnesses" as const, detail: "witnesses" as const, question: "Did anyone see it?", why: "", status: "OPEN" as const, answer: null,
        chips: ["Yes, co-workers", "No, just us"],
        followUps: { "Yes, co-workers": { question: "What are their names?", why: "", chips: [] } },
      };
      expect(plannedFollowUp(witnesses, "yes, CO-WORKERS", "UK")).to.deep.equal({ chip: "Yes, co-workers", followUp: witnesses.followUps["Yes, co-workers"] });
      expect(plannedFollowUp(witnesses, "No, just us", "UK")).to.deep.equal({ chip: "No, just us", followUp: null });
      expect(plannedFollowUp(witnesses, "my friend Sam", "UK")).to.deep.equal({ chip: null, followUp: null });
      expect(plannedFollowUp(ukPlaceQuestion(), "in Edinburgh", "UK").chip).to.equal("Scotland");
    });

    it("tells which language text is in, and never lets Chinese or Japanese through", () => {
      expect(fitsLanguage("Who is the problem with?", "en")).to.equal(true);
      expect(fitsLanguage("누구와의 문제인가요?", "en")).to.equal(false);
      expect(fitsLanguage("對方是誰?", "en")).to.equal(false);
      expect(fitsLanguage("누구와의 문제인가요?", "ko")).to.equal(true);
      expect(fitsLanguage("Who is it?", "ko")).to.equal(false);
      expect(fitsLanguage("仁川", "ko", "chip")).to.equal(false);
      expect(fitsLanguage("2023", "ko", "chip")).to.equal(true);
      expect(languageOf("My manager let me go")).to.equal("en");
      expect(languageOf("팀장님이 그만 나오라고 했어요")).to.equal("ko");
    });

    it("reads the language of the account as a whole, not from one place name or business name (retest 2026-12-16)", () => {
      // A Korean place name in English, or a business called "Ang Holdings", doesn't change the language.
      expect(languageOf("Please answer in English. I work in 인천. My former employer Cedar Tile may dispute a shift.", "KR")).to.equal("en");
      expect(languageOf("I paid Ang Holdings ₱18,000 for a printer in Pasay. Delivery is due next month.", "PH")).to.equal("en");
      expect(languageOf("I rent a studio in Suwon. My landlord, Jun Han, says he will only return my deposit later.", "KR")).to.equal("en");
      expect(languageOf("저는 서린이고 대전 유성구 한들인쇄에서 일합니다. Cedar Tile 문자를 받았어요.", "KR")).to.equal("ko");
      // Plain Filipino with none of the old marker words, and natural Taglish, are Filipino.
      expect(languageOf("Nagbabantang magreklamo dahil sa sirang gamit. Paano maghanda?", "PH")).to.equal("tl");
      expect(languageOf("Magandang araw. Paano magsimula? Magtanong muna tayo.", "PH")).to.equal("tl");
      expect(languageOf("Ako si Nena Tolosa, may-ari ng sound system sa Marikina. What should I save?", "PH")).to.equal("tl");
      expect(languageOf("Bumili ako sa Tala Paper sa Iloilo.", "PH")).to.equal("tl");
      expect(languageOf("Nagbabantang magreklamo dahil sa sirang gamit.", "UK")).to.equal("en");
    });

    it("gives each UK part its own largest towns to tap, after the part is chosen", () => {
      const place = ukPlaceQuestion();
      expect(place.followUps["Scotland"]!.chips).to.deep.equal(["Glasgow", "Edinburgh", "Aberdeen", "Dundee"]);
      expect(place.followUps["England and Wales"]!.chips[0]).to.equal("London");
      expect(place.followUps["Outside the UK"]).to.equal(undefined);
    });

    it("drops a check's follow-up written in another language than the case's", () => {
      const reply = '{"answer":"supervisor","edits":[],"followUp":{"question":"你的工資是多少?","why":"","chips":[]}}';
      expect(parseTurn(reply, "supervisor", "en", "")).to.equal(null);
      expect(parseTurn('{"answer":"관리자","edits":[],"followUp":{"question":"월급은 얼마였나요?","why":"","chips":["월 200만 원"]}}', "관리자", "ko", "")?.followUp).to.deep.equal({
        question: "월급은 얼마였나요?",
        why: "",
        chips: ["월 200만 원"],
      });
    });

    it("requires the answer to come from the current message and rejects an invented party", () => {
      expect(parseTurn('{"answer":"Leeds","edits":[]}', "I am Priya", "en", "The flat is in Leeds")).to.equal(null);
      expect(parseTurn('{"answer":null,"reply":"Updated.","edits":[{"detail":"otherSide","value":"Sam","people":[{"name":"Sam","kind":"opponent"}]}]}', "I am Priya", "en", "Mr Whitfield")).to.equal(null);
      expect(parseTurn("no json", "Supervisor", "en", "")).to.equal(null);
    });
  });

  describe("answering", () => {
    let stored: any;
    let caseUpdates: any[];
    let messages: { role: string; content: string }[];
    let checks: string[];
    let checkReply: unknown;
    let checkFails: boolean;
    let pendingTurn: boolean;
    let finished: { cleared: number; scheduled: string[] };
    let saveConflict: boolean;

    const plan = (): QuestionPlan => ({
      version: 1,
      dropped: [],
      questions: [
        ukPlaceQuestion(),
        { id: "terms", detail: "terms", question: "What was your job, and your pay?", why: "It sets what you're owed.", chips: ["Under £20,000", "£20,000 – 30,000"], followUps: {}, status: "OPEN", answer: null },
        {
          id: "witnesses", detail: "witnesses", question: "Did anyone see it happen?", why: "They can back you up.", chips: ["Yes, co-workers", "No, just us"],
          followUps: { "Yes, co-workers": { question: "What are their names?", why: "Your lawyer may ask them.", chips: ["I'll add names later"] } },
          status: "OPEN", answer: null,
        },
      ],
    });

    beforeEach(() => {
      stash(ClientCaseSvc, ["load", "prepareChanges"]);
      stash(CaseAccess, ["assertCanEdit"]);
      stash(CaseQuestionsRepo, ["find", "saveIfUnchanged"]);
      stash(IntakeChatRepo, ["listByCase", "hasPendingTurn"]);
      stash(IntakeChatSvc, ["forgetSession"]);
      stash(ClientCaseRepo, ["clearReadiness"]);
      stash(ClientIntakeSvc, ["get", "scheduleAuto"]);
      stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]);

      stored = { caseId: CASE_ID, status: "OPEN", total: 3, plan: plan(), updatedAt: new Date(1) };
      caseUpdates = [];
      messages = [];
      checks = [];
      checkReply = undefined;
      checkFails = false;
      pendingTurn = false;
      finished = { cleared: 0, scheduled: [] };
      saveConflict = false;

      (ClientCaseSvc as any).load = async () => ({ id: CASE_ID });
      (CaseAccess as any).assertCanEdit = async () => {};
      (ClientCaseSvc as any).prepareChanges = async (_ws: ClientWorkspace, _c: string, input: any) => ({
        ...(input.ukJurisdiction !== undefined && { ukJurisdiction: input.ukJurisdiction, outsideUk: !!input.outsideUk }),
        ...(input.where !== undefined && { jurisdiction: input.where || null }),
      });
      (ClientIntakeSvc as any).get = async () => ({ people: [], formFields: {} });
      (IntakeChatRepo as any).listByCase = async () => [
        { role: "user", content: "I'm Priya. My landlord, Mr Whitfield, is keeping £1,120 of my £1,450 deposit after I moved out of 14 Alder Court in Leeds on 12 March 2026. He gave no invoices." },
        ...messages,
      ];
      (CaseQuestionsRepo as any).find = async () => (stored ? JSON.parse(JSON.stringify({ ...stored, updatedAt: stored.updatedAt.toISOString() }), (k, v) => (k === "updatedAt" ? new Date(v) : v)) : null);
      (CaseQuestionsRepo as any).saveIfUnchanged = async (_id: string, seen: Date, data: any, exchange: any) => {
        if (saveConflict || seen.getTime() !== stored.updatedAt.getTime()) return false;
        stored = { ...stored, ...data, updatedAt: new Date(stored.updatedAt.getTime() + 1) };
        messages.push({ role: "assistant", content: exchange.asked }, { role: "user", content: exchange.said });
        if (exchange.reply) messages.push({ role: "assistant", content: exchange.reply });
        if (exchange.place) caseUpdates.push(JSON.parse(JSON.stringify(exchange.place)));
        if (exchange.refresh) finished.cleared++;
        return true;
      };
      (IntakeChatRepo as any).hasPendingTurn = async () => pendingTurn;
      (IntakeChatSvc as any).forgetSession = async () => {};
      (ClientCaseRepo as any).clearReadiness = async () => void (finished.cleared += 1);
      (ClientIntakeSvc as any).scheduleAuto = async (_c: string, _u: string, reason: string) => void finished.scheduled.push(reason);
      (chatWonder as any).getChatWonderSessionId = async () => "s1";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        checks.push(prompt);
        if (checkFails) throw new Error("Chat Wonder down");
        const words = /The client's answer: (.*)/.exec(prompt)?.[1];
        return { response: JSON.stringify(checkReply ?? { answer: words, edits: [] }) };
      };
    });

    const answer = (questionId: string, text: string, via: "tap" | "typed" | "voice" = "tap", ws = UK) => ClientQuestionsSvc.answer(ws, "user-1", CASE_ID, { questionId, text, via });

    it("records the town from a location reminder without asking for the same city again", async () => {
      const text = "I already said it is in Alder, Leeds";
      const state = await answer("place", text, "typed");
      expect(state.current?.id).to.equal("terms");
      expect(caseUpdates).to.deep.equal([{ jurisdiction: "Leeds", ukJurisdiction: "England and Wales", outsideUk: false }]);
      expect(state.history[0]).to.include({ answer: text, value: "Leeds, England and Wales" });
    });

    it("does not ask for a witness immediately after accepting a correction naming that witness", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: PlannedQuestion) => q.detail !== "place");
      const text = "I was a driver paid £15 an hour. One correction: my coworker Sam witnessed it.";
      checkReply = {
        answer: "I was a driver paid £15 an hour.",
        edits: [{ detail: "witnesses", value: "Sam", people: [{ name: "Sam", kind: "witness" }], answersQuestion: true, evidence: "my coworker Sam witnessed it" }],
        reply: "I've recorded Sam as your witness.",
      };
      const state = await answer("terms", text, "typed");
      expect(state.correctedDetails?.witnesses).to.equal("Sam");
      expect(state.current?.detail).not.to.equal("witnesses");
      expect(state.history).to.have.length(1);
      expect(await ClientQuestionsSvc.read(UK, CASE_ID)).to.deep.equal(state);
    });

    for (const via of ["typed", "voice"] as const) {
      it(`keeps location open and acknowledges Priya's ${via} correction`, async () => {
        const text = "you got one thing wrong. I am Priya. I am not the other side";
        checkReply = { answer: null, edits: [{ detail: "otherSide", value: "Mr Whitfield", people: [{ name: "Priya", kind: "client" }, { name: "Mr Whitfield", kind: "opponent" }] }], reply: "You're the tenant. Mr Whitfield is the other side." };
        const state = await answer("place", text, via);
        expect(state.current?.id).to.equal("place");
        expect(state.answered).to.equal(0);
        expect(state.history.at(-1)).to.include({ answer: text, value: null, reply: "You're the tenant. Mr Whitfield is the other side." });
        expect(caseUpdates).to.deep.equal([]);
        expect(state.correctedDetails).to.deep.equal({ otherSide: "Mr Whitfield" });
        expect(await ClientQuestionsSvc.read(UK, CASE_ID)).to.deep.equal(state);
        expect(await answer("place", text, via)).to.deep.equal(state);
        expect(messages).to.have.length(3);
      });
    }

    it("accepts both a role correction and Leeds in one answer, advancing once", async () => {
      const text = "I'm the tenant, and yes, the flat was in Leeds, England.";
      checkReply = { answer: "Leeds, England", town: "Leeds", edits: [{ detail: "otherSide", value: "Mr Whitfield", people: [{ name: "Priya", kind: "client" }, { name: "Mr Whitfield", kind: "opponent" }] }], reply: "You're the tenant and the flat was in Leeds." };
      const state = await answer("place", text, "typed");
      expect(caseUpdates).to.deep.equal([{ ukJurisdiction: "England and Wales", outsideUk: false, jurisdiction: "Leeds" }]);
      expect(state).to.include({ answered: 1 });
      expect(state.current?.id).to.equal("terms");
      expect(state.history[0]?.value).to.equal("Leeds, England and Wales");
      expect(state.correctedDetails?.otherSide).to.equal("Mr Whitfield");
    });

    it("finishes the location when the client supplies the region for a known town", async () => {
      stored.plan.knownTown = "Newport";
      const state = await answer("place", "England and Wales");
      expect(caseUpdates[0]).to.include({ jurisdiction: "Newport", ukJurisdiction: "England and Wales" });
      expect(state.current?.id).to.equal("terms");
      expect(state.history[0]?.value).to.equal("Newport, England and Wales");
    });

    it("saves a corrected town while asking for pay and asks only for its missing region", async () => {
      stored.plan.questions = [stored.plan.questions[1]];
      stored.total = 1;
      const text = "My pay was £450 a week. I mixed up the addresses. The site was in Newport.";
      checkReply = { answer: "£450 a week", town: "Newport", edits: [{ detail: "place", value: "Newport", answersQuestion: false }], reply: "I've recorded the site in Newport." };
      const state = await answer("terms", text, "typed");
      expect(state).to.include({ total: 2, answered: 1, status: "OPEN" });
      expect(state.current?.question).to.include("Newport");
      expect(caseUpdates[0]).to.include({ jurisdiction: "Newport", ukJurisdiction: null });
      expect(await ClientQuestionsSvc.read(UK, CASE_ID)).to.deep.equal(state);
      expect((await answer("place", "England and Wales")).status).to.equal("DONE");
    });

    it("confirms or rejects a proposed town without persisting the suggestion as an answer", async () => {
      const propose = () => {
        stored.plan.proposedTown = "Leeds";
        Object.assign(stored.plan.questions[0], { question: "Did this happen in Leeds, England and Wales?", chips: ["Yes", "Somewhere else"] });
      };
      propose();
      expect((await answer("place", "Somewhere else")).current?.chips).to.deep.equal(UK_PLACE_CHIPS);
      expect(caseUpdates).to.deep.equal([]);
      propose();
      expect((await answer("place", "Yes")).current?.id).to.equal("terms");
      expect(caseUpdates[0].jurisdiction).to.equal("Leeds");
    });

    it("updates only the disputed deduction in an outstanding question, keeping history intact", async () => {
      stored.plan.questions[1].question = "Why was £1,120 withheld from the £1,450 deposit?";
      checkReply = { answer: null, edits: [{ detail: "terms", answersQuestion: false, value: "£1,020 withheld from £1,450", replace: { before: "£1,120", after: "£1,020" } }], reply: "I've updated the amount withheld to £1,020." };
      const state = await answer("place", "Actually he kept £1,020.", "typed");
      expect(state.answered).to.equal(0);
      expect(stored.plan.questions[1].question).to.equal("Why was £1,020 withheld from the £1,450 deposit?");
      expect(messages[1].content).to.equal("Actually he kept £1,020.");
    });

    it("preserves an ambiguous correction on the town follow-up without filling the town", async () => {
      await answer("place", "Scotland");
      checkReply = { answer: null, edits: [], reply: "Which amount should I change, and what should it be?" };
      const state = await answer("place.followUp", "You've got the amount wrong.", "typed");
      expect(state.current?.id).to.equal("place.followUp");
      expect(state.history.at(-1)?.value).to.equal(null);
      expect(state.answered).to.equal(0);
      expect(caseUpdates).to.have.length(1);
    });

    it("recovers a legacy false location and preserves its transcript and subsequent skip", async () => {
      const wrong = "I am Priya. I am not the other side.";
      Object.assign(stored.plan.questions[0], { status: "ANSWERED", answer: wrong });
      stored.plan.questions[1].status = "SKIPPED";
      const state = await ClientQuestionsSvc.read(UK, CASE_ID);
      expect(state?.current?.id).to.equal("place");
      expect(state).to.include({ answered: 0, skipped: 1 });
      expect(state?.history[0]).to.include({ answer: wrong, value: null });
      const fixed = await answer("place", "Scotland");
      expect(fixed.current?.id).to.equal("place.followUp");
      expect(fixed.history.map((h) => h.answer)).to.deep.equal([wrong, null, "Scotland"]);
    });

    it("puts a tapped UK place on the case, keeps both in the chat, and asks for the town without moving the bar", async () => {
      const state = await answer("place", "Scotland");
      expect(caseUpdates).to.deep.equal([{ ukJurisdiction: "Scotland", outsideUk: false }]);
      expect(messages).to.deep.equal([
        { role: "assistant", content: "Which part of the UK did this happen in?" },
        { role: "user", content: "Scotland" },
      ]);
      expect(state.current).to.deep.include({ id: "place.followUp", detail: "place", question: "Which town or city?", followUp: true });
      expect(state).to.deep.include({ answered: 0, skipped: 0 });
      expect(state.history[0]).to.deep.include({ id: "place", question: "Which part of the UK did this happen in?", why: ukPlaceQuestion().why, answer: "Scotland", value: "Scotland", skipped: false });

      const next = await answer("place.followUp", "Glasgow", "typed");
      expect(caseUpdates[1]).to.deep.equal({ jurisdiction: "Glasgow" });
      expect(next.current).to.deep.include({ id: "terms", followUp: false });
      expect(next.answered).to.equal(1);
      expect(checks).to.deep.equal([]);
    });

    it("saves the town and its region together, and offers only the UK's three parts", async () => {
      expect((await answer("place", "I was in Glasgow", "typed")).current?.id).to.equal("terms");
      expect(caseUpdates[0]).to.deep.equal({ jurisdiction: "Glasgow", ukJurisdiction: "Scotland", outsideUk: false });
      expect(ukPlaceQuestion().chips).to.deep.equal(["England and Wales", "Scotland", "Northern Ireland"]);
    });

    it("checks a dictated KR town and puts the accepted town on the case", async () => {
      stored.plan.questions = [{ id: "place", detail: "place", question: "어느 지역인가요?", why: "", chips: [], followUps: {}, status: "OPEN", answer: null }];
      stored.total = 1;
      checkReply = { answer: "서울", town: "서울", edits: [] };
      const state = await answer("place", "서울", "voice", KR);
      expect(caseUpdates[0]).to.deep.equal({ jurisdiction: "서울" });
      expect(checks).to.have.length(1);
      expect(state.status).to.equal("DONE");
    });

    it("uses a complete Korean answer for two pending details without a redundant planned follow-up", async () => {
      stored.plan.language = "ko";
      stored.plan.questions = stored.plan.questions.slice(1);
      const [terms, goal] = stored.plan.questions;
      Object.assign(terms, { question: "월급은 얼마였나요?", followUps: { "*": { question: "금액은요?", why: "", chips: [] } } });
      Object.assign(goal, { id: "goal", detail: "goal", question: "원하는 결과는 무엇인가요?" });
      const text = "월급은 300만원이고 밀린 월급을 받고 싶어요.";
      checkReply = { answer: "월급은 300만원", edits: [{ detail: "goal", value: "밀린 월급을 받고 싶어요", answersQuestion: true, evidence: "밀린 월급을 받고 싶어요" }], reply: "월급과 원하시는 결과를 기록했어요." };
      const state = await answer("terms", text, "voice", KR);
      expect(state).to.include({ status: "DONE", answered: 2 });
      expect(state.history).to.have.length(1);
      expect(checks[0]).to.include(goal.question);
    });

    it("rechecks an incomplete interpretation without asking the client to repeat a volunteered fact", async () => {
      stored.plan.questions = stored.plan.questions.slice(1);
      let attempts = 0;
      (chatWonder as any).callChatWonderRest = async () => {
        const edit = { detail: "witnesses", value: "Morgan", people: [{ name: "Morgan", kind: "witness" }],
          ...(attempts++ > 0 && { answersQuestion: true, evidence: "Morgan saw the delivery" }) };
        return { response: JSON.stringify({ answer: "£240", edits: [edit], reply: "I've added Morgan as a witness." }) };
      };
      const state = await answer("terms", "The goods cost £240. Morgan saw the delivery.", "typed");
      expect(state).to.include({ status: "DONE", answered: 2 });
      expect(state.history).to.have.length(1);
      expect(attempts).to.equal(2);
    });

    it("follows a tapped chip's own follow-up without asking the AI", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail === "witnesses");
      const state = await answer("witnesses", "Yes, co-workers");
      expect(checks).to.deep.equal([]);
      expect(state.current).to.deep.include({ id: "witnesses.followUp", question: "What are their names?", chips: ["I'll add names later"] });
    });

    it("asks the AI about a typed answer that isn't a chip, and follows up when it's incomplete", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail === "terms");
      checkReply = { answer: "I was a supervisor", edits: [], followUp: { question: "And what was your pay?", why: "It sets what you're owed.", chips: ["Under £20,000"] } };
      const state = await answer("terms", "I was a supervisor", "typed");
      expect(checks).to.have.length(1);
      expect(checks[0]).to.include("The client's answer: I was a supervisor");
      expect(state.current).to.deep.include({ id: "terms.followUp", question: "And what was your pay?", followUp: true });
    });

    it("accepts a complete answer or a typed chip and preserves progress when interpretation fails", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail !== "place");
      let state = await answer("terms", "Supervisor on £24,000", "voice");
      expect(state.current!.id).to.equal("witnesses");

      state = await answer("witnesses", "no, just us", "typed");
      expect(checks).to.have.length(1);
      expect(state.status).to.equal("DONE");

      stored = { caseId: CASE_ID, status: "OPEN", total: 3, plan: plan(), updatedAt: new Date(1) };
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail === "terms");
      checkFails = true;
      expect(await errorOf(answer("terms", "Supervisor", "typed"))).to.deep.equal({ status: 503, code: "QUESTION_ANSWER_UNCLEAR" });
      expect(stored.plan.questions[0].status).to.equal("OPEN");
    });

    it("skips a question for the lawyer to ask, in the client's own words", async () => {
      const state = await ClientQuestionsSvc.skip(UK, "user-1", CASE_ID, { questionId: "place", text: "잘 모르겠어요." });
      expect(messages.at(-1)).to.deep.equal({ role: "user", content: "잘 모르겠어요." });
      expect(state).to.deep.include({ skipped: 1, answered: 0 });
      expect(state.history[0]).to.deep.include({ id: "place", answer: null, skipped: true });
      expect(caseUpdates).to.deep.equal([]);

      await ClientQuestionsSvc.skip(UK, "user-1", CASE_ID, { questionId: "terms" });
      expect(messages.at(-1)).to.deep.equal({ role: "user", content: "I'm not sure." });
    });

    it("leaves a detail answered when only its follow-up is skipped", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail === "witnesses");
      await answer("witnesses", "Yes, co-workers");
      const state = await ClientQuestionsSvc.skip(UK, "user-1", CASE_ID, { questionId: "witnesses.followUp" });
      expect(state).to.deep.include({ status: "DONE", answered: 1, skipped: 0 });
      expect(state.history.map((h) => [h.id, h.skipped])).to.deep.equal([["witnesses", false], ["witnesses.followUp", true]]);
    });

    it("after the last question, reads the case once and asks the readiness check again", async () => {
      stored.plan.questions = stored.plan.questions.filter((q: any) => q.detail === "terms");
      await answer("terms", "Under £20,000");
      expect(stored.status).to.equal("DONE");
      expect(finished).to.deep.equal({ cleared: 1, scheduled: ["questions"] });
    });

    it("refuses an answer to a question the screen isn't on any more", async () => {
      expect(await errorOf(answer("terms", "Under £20,000"))).to.deep.equal({ status: 409, code: "QUESTION_NOT_CURRENT" });
      saveConflict = true;
      expect(await errorOf(answer("place", "Scotland"))).to.deep.equal({ status: 409, code: "QUESTION_NOT_CURRENT" });
      expect(messages).to.deep.equal([]);
      expect(caseUpdates).to.deep.equal([]);
    });

    it("refuses before the list exists, after it's done, and while a chat answer is being written", async () => {
      stored = null;
      expect(await errorOf(answer("place", "Scotland"))).to.deep.equal({ status: 409, code: "QUESTIONS_NOT_STARTED" });
      stored = { caseId: CASE_ID, status: "DONE", total: 0, plan: { version: 1, dropped: [], questions: [] }, updatedAt: new Date(1) };
      expect(await errorOf(answer("place", "Scotland"))).to.deep.equal({ status: 409, code: "QUESTIONS_DONE" });
      stored = { caseId: CASE_ID, status: "OPEN", total: 3, plan: plan(), updatedAt: new Date(1) };
      pendingTurn = true;
      expect(await errorOf(answer("place", "Scotland"))).to.deep.equal({ status: 409, code: "TURN_IN_PROGRESS" });
    });
  });

  describe("the route", () => {
    let role: string;
    let sensitiveAgreed: boolean;
    const post = (as: string) => request(app).post(`/api/client/cases/${CASE_ID}/questions`).set({ Authorization: `Bearer ${loginToken(as).accessToken}` });

    beforeEach(() => {
      stash(prisma.user as any, ["findUnique"]);
      stash(ClientCaseSvc, ["workspaceFor"]);
      stash(ConsentRepo, ["find"]);
      stash(LegacyConversationSvc, ["start"]);
      role = "USER";
      sensitiveAgreed = true;
      (prisma.user as any).findUnique = async () => ({ role, name: "Sam Client", username: "sam.1234" });
      (ConsentRepo as any).find = async (_userId: string, purpose: string) => (purpose === "SENSITIVE_INFO" && sensitiveAgreed ? { withdrawnAt: null } : null);
      (ClientCaseSvc as any).workspaceFor = async (userId: string) => ({ ...UK, tenantCode: userId === "ph-client" ? "PH" : "UK" });
      (LegacyConversationSvc as any).start = async () => ({ status: "OPEN", total: 1, answered: 0, skipped: 0, current: { id: "goal" }, history: [] });
    });

    it("answers with where the questions are", async () => {
      const res = await post("q-client-1");
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.include({ status: "OPEN", total: 1 });
    });

    it("is refused until the client agrees to sensitive information", async () => {
      sensitiveAgreed = false;
      const res = await post("q-client-2");
      expect(res.status).to.equal(403);
      expect(res.body.code).to.equal("CONSENT_REQUIRED");
    });

    it("accepts a Philippine client and refuses a lawyer", async () => {
      expect((await post("ph-client")).status).to.equal(200);
      role = "LAWYER";
      expect((await post("q-lawyer")).body.code).to.equal("CLIENT_ACCOUNT_ONLY");
    });

    it("answers and skips, refusing an answer with no text or an unknown way of giving it", async () => {
      stash(LegacyConversationSvc, ["answer", "skip"]);
      const seen: unknown[] = [];
      (LegacyConversationSvc as any).answer = async (_ws: unknown, _u: string, _c: string, input: unknown) => {
        seen.push(input);
        return { status: "OPEN" };
      };
      (LegacyConversationSvc as any).skip = async (_ws: unknown, _u: string, _c: string, input: unknown) => {
        seen.push(input);
        return { status: "OPEN" };
      };
      const auth = { Authorization: `Bearer ${loginToken("q-client-3").accessToken}` };
      const answer = (body: object) => request(app).post(`/api/client/cases/${CASE_ID}/questions/answer`).set(auth).send(body);

      expect((await answer({ questionId: "terms", text: "  Supervisor  ", via: "typed" })).status).to.equal(200);
      expect((await answer({ questionId: "terms", text: "   ", via: "typed" })).status).to.equal(400);
      expect((await answer({ questionId: "terms", text: "Supervisor", via: "telepathy" })).status).to.equal(400);
      expect((await request(app).post(`/api/client/cases/${CASE_ID}/questions/skip`).set(auth).send({ questionId: "terms" })).status).to.equal(200);
      expect(seen).to.deep.equal([{ questionId: "terms", text: "Supervisor", via: "typed" }, { questionId: "terms" }]);
    });
  });
});
