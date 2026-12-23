/** What a client types on the case form ("What happened", "What you want") is their own account: the
 * Overview and the Interview have it, cited to the form (#918). Runs on a real database with the AI's
 * replies stubbed. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import prisma from "../src/lib/prisma";
import type { CaseIntake } from "../src/types/client-intake";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc, { fingerprintOf } from "../src/services/client-intake.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import { openConversation, sendConversationTurn } from "../src/services/client-conversation.service";
import { reviewDocumentClaims, sourcedOverview } from "../src/services/intake-claim-review";
import ConsentSvc from "../src/services/consent.service";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import { buildIntakePrompt, parseIntakeReply } from "../src/utils/client-intake-extract";
import { redactionPeople } from "../src/utils/brief-redaction";
import { FORM_NOTE_ID, formNoteRevision, formNoteText } from "../src/utils/intake-form-note";

const model = require("../src/utils/chatWonder");

const NOTE = "What happened: My landlord Dana Holt gave me notice on 15 September 2026. The tribunal deadline is 20 December 2026. I am worried about my mortgage.\n\n" +
  "What I want: I want my deposit of £900 back.";
const READING = {
  people: [{ name: "Dana Holt", role: "landlord", kind: "opponent", sources: ["F1"] }],
  timeline: [{ text: "The landlord gave notice on 15 September 2026.", date: "2026-09-15", datePrecision: "DAY", sources: ["F1"] }],
  facts: [{ text: "The client rents from Dana Holt.", sources: ["F1"] }],
  goals: [{ text: "I want my deposit of £900 back.", display: "The client wants their deposit of £900 back.", sources: ["F1"] }],
  concerns: [{ text: "Paying the mortgage", sources: ["F1"] }],
  deadlines: [{ text: "Tribunal deadline", date: "2026-12-20", sources: ["F1"] }],
  reasonGiven: [], relationship: [{ text: "Tenant and landlord", sources: ["F1"] }],
  accountDetails: [{ kind: "laterDevelopment", text: "gave me notice on 15 September 2026", display: "Notice was given on 15 September 2026.", sources: ["F1"] }],
  storySoFar: [{ kind: "FACT", text: "You were given notice on **15 September 2026**.", sources: ["F1"] }],
};
const caseDetails = { title: "Deposit", caseAreas: ["Housing"], ukJurisdiction: null, where: null, side: null, notes: NOTE };
const parse = (reply: object, notes: string | null = NOTE) => parseIntakeReply(JSON.stringify(reply), [], [], [], notes);

describe("the case form's note in the intake reading (#918)", () => {
  it("is given to the reader as evidence it can cite, and stays out of the details it must not repeat", () => {
    const prompt = buildIntakePrompt({ caseDetails, parties: [], messages: [], documents: [], documentExcerpts: "", today: "2026-12-01" });
    expect(prompt).to.include("The client's case form (F1)").and.include(NOTE);
    expect(prompt).to.include("Only the client's messages and case form are evidence");
    expect(prompt).to.include("The client's note: given below as F1");
    expect(prompt.split(NOTE)).to.have.length(2);
  });

  it("changes nothing for a case without one", () => {
    const prompt = buildIntakePrompt({ caseDetails: { ...caseDetails, notes: "What happened: " }, parties: [], messages: [], documents: [], documentExcerpts: "", today: "2026-12-01" });
    expect(prompt).not.to.include("F1").and.not.include("case form is");
    expect(prompt).to.include("The client's note: none").and.include("Only the client's messages are evidence.");
  });

  it("keeps every kind of item cited to it, as something the client entered", () => {
    const read = parse(READING)!;
    for (const list of [read.people, read.timeline, read.facts, read.goals, read.concerns, read.deadlines, read.relationship, read.currentStatus, read.storySoFar]) {
      expect(list).to.have.length(1);
      expect(list[0]!.sources.map(s => s.kind)).to.deep.equal(["CASE_DETAILS"]);
    }
    expect(read.goals[0]!.sources[0]!.quote).to.equal("I want my deposit of £900 back.");
  });

  it("drops a citation to a form note that isn't there, a name it doesn't have and a clause it doesn't say", () => {
    expect(parse(READING, null)).to.be.null;
    expect(parse({ people: [{ name: "Someone Else", role: "landlord", sources: ["F1"] }], missing: [{ question: "Who?" }] })!.people).to.be.empty;
    expect(parse({ accountDetails: [{ kind: "offer", text: "offered me £50", sources: ["F1"] }], missing: [{ question: "Who?" }] })!.currentStatus).to.be.empty;
  });

  it("keeps a document that disagrees as a conflict, checked against what the client wrote", async () => {
    const docs = [{ id: "d", name: "Letter.pdf", extractionRevision: "v1", passages: [{ id: "p", caseDocumentId: "d", handle: "P1", pageNumber: 1, chunkIds: ["p"], text: "The deposit was £700." }] }];
    const read = parseIntakeReply(JSON.stringify({ conflicts: [{ description: "The deposit amount", sources: ["F1", { passage: "P1", quote: "The deposit was £700." }] }] }), docs, [], [], NOTE)!;
    let rows: any[] = [];
    await reviewDocumentClaims(read, docs, [], async prompt => {
      rows = JSON.parse(prompt.split("\n").at(-1)!);
      return JSON.stringify({ supported: rows.map(r => r.id) });
    }, NOTE);
    expect(rows[0].sources.map((s: any) => [s.author, s.passage])).to.deep.equal([["Client", formNoteText(NOTE)], ["Letter.pdf", "The deposit was £700."]]);
    expect(read.conflicts).to.have.length(1);
  });

  it("lets the form correct itself, never something said later in the chat", () => {
    const at = new Date();
    const details = (terms: [string, string][]) => ({ accountDetails: terms.map(([text, source]) => ({ kind: "amountInDispute", text, sources: [source] })) });
    const terms = (rows: [string, string][], notes: string, chat = "") => parseIntakeReply(JSON.stringify(details(rows)), [], [{ id: "m", role: "user", text: chat, at }], [], notes)!.roleAndTerms.map(t => t.text);
    expect(terms([["The deposit was £900", "F1"], ["£950, not £900", "F1"]], "The deposit was £900. £950, not £900.")).to.have.length(1);
    expect(terms([["The deposit was £900", "M1"], ["£950, not £900", "F1"]], "£950, not £900.", "The deposit was £900")).to.have.length(2);
  });

  it("writes the summary from it", () => {
    expect(sourcedOverview(parse(READING)!, [])).to.equal(
      "The client rents from Dana Holt. The landlord gave notice on 15 September 2026. The client wants their deposit of £900 back.");
  });

  it("accepts a passage-shaped citation of the form, and never lets one lose a town a message gave", () => {
    const messages = [{ id: "m", role: "user" as const, text: "It happened in York.", at: new Date() }];
    const read = parseIntakeReply(JSON.stringify({ facts: [{ text: "The client rents.", sources: [{ passage: "F1", quote: "x" }] }],
      incidentTown: [{ text: "York", sources: ["M1", "F1", { passage: "F1", quote: "x" }] }] }), [], messages, [], NOTE)!;
    expect(read.facts[0]!.sources.map(s => s.kind)).to.deep.equal(["CASE_DETAILS"]);
    expect(read.incidentTown?.sources.map(s => s.kind)).to.deep.equal(["CLIENT"]);
  });

  it("never makes the client their own opponent when the form introduces them", () => {
    const read = parse({ people: [{ name: "Robin", role: "landlord", kind: "opponent", sources: ["F1"] }] }, "What happened: My name is Robin.")!;
    expect(read.people[0]!.kind).to.equal("unknown");
  });

  it("reads a Korean note without the form's English headings", () => {
    expect(formNoteText("What happened: 해고\n\nWhat I want: 복직")).to.equal("해고\n\n복직");
    expect(formNoteRevision("What happened: ")).to.be.null;
  });
});

describe("a case made with the form (#918)", () => {
  let scope: { workspace: ClientWorkspace; userId: string };
  let output: object, prompts: string[], jobs: any[], withdrawn: (items: { id: string; text: string }[]) => object[], consent: boolean;
  let proposed: object, review: (input: any) => object, seen: any;
  const restore: (() => void)[] = [];
  function stub(target: any, key: string, fn: Function) {
    const previous = target[key];
    target[key] = fn;
    restore.push(() => { target[key] = previous; });
  }

  beforeEach(async () => {
    const userId = randomUUID();
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    await prisma.caseArea.upsert({ where: { country_code: { country: "UK", code: "HOUSING" } }, create: { country: "UK", code: "HOUSING", name: "Housing", description: "" }, update: {} });
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.invalid`, username: userId, tenant: { connect: { code: "UK" } } } });
    scope = { userId, workspace: await ClientCaseSvc.workspaceFor(userId, "Client") };
    output = READING; prompts = []; jobs = []; withdrawn = () => []; consent = true; seen = null;
    proposed = { connection: "general", reply: "Noted.", suggestions: [], edits: [] };
    review = data => ({ accepted: data.proposed.map((_: unknown, i: number) => i) });
    stub(ConsentSvc, "mayRunAi", async () => consent);
    stub(AiGenerationQueue, "enqueue", (job: any) => { jobs.push(job); });
    stub(model, "getChatWonderSessionId", async () => "controlled");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      prompts.push(prompt);
      if (prompt.startsWith("[intake conversation]")) {
        const turn = JSON.parse(prompt.slice("[intake conversation] ".length));
        if (turn.task !== "answer") seen = turn;
        return { response: JSON.stringify(turn.task === "answer" ? { reply: "Noted.", suggestions: [] } : proposed) };
      }
      if (prompt.includes("You are organising a client's intake conversation")) return { response: JSON.stringify(output) };
      if (prompt.includes("Review the quoted current case details")) {
        return { response: JSON.stringify({ withdrawn: withdrawn(JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)).items) }) };
      }
      if (prompt.includes("Verify each proposed claim")) {
        return { response: JSON.stringify({ supported: JSON.parse(prompt.split("\n").at(-1)!).map((r: { id: string }) => r.id) }) };
      }
      if (prompt.includes("Extract the location")) return { response: "{}" };
      const input = JSON.parse(prompt.slice(prompt.indexOf("\n") + 1));
      if ("reviewTurn" in input) return { response: JSON.stringify({ reply: "keep", draft: "keep", suggestions: [], missingEdits: [], correctionRequested: true,
        filing: { destination: "current", evidence: input.clientMessage, duration: "turn", passages: "all", documentIds: [] } }) };
      if ("proposedSentences" in input) return { response: JSON.stringify({ requestQuote: null, sentences: [] }) };
      if ("proposed" in input) return { response: JSON.stringify(review(input)) };
      return { response: "{}" };
    });
  });
  afterEach(async () => {
    for (const undo of restore.splice(0)) undo();
    const { userId } = scope;
    await prisma.clientConversation.deleteMany({ where: { userId } });
    await prisma.case.deleteMany({ where: { userId } });
    await prisma.organizationMember.deleteMany({ where: { userId } });
    await prisma.organization.deleteMany({ where: { createdById: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  const make = async (notes?: string, others?: { name: string; role: string }[]) => (await ClientCaseSvc.create(scope.workspace, scope.userId,
    { title: "Deposit", areas: ["HOUSING"], ukJurisdiction: null, outsideUk: false, ...(notes && { notes }), ...(others && { others }) } as any)).id;
  async function run() {
    const job = jobs.shift();
    await ClientIntakeSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt);
  }
  const read = (caseId: string) => ClientIntakeSvc.get(scope.workspace, caseId);
  const say = (caseId: string, content: string) => prisma.intakeMessage.create({ data: { caseId, role: "user", content, userId: scope.userId } });
  const formItems = (intake: CaseIntake) => [...intake.facts, ...intake.goals, ...intake.timeline, ...intake.deadlines, ...intake.concerns]
    .filter(i => i.sources.some(s => s.kind === "CASE_DETAILS"));

  it("is read as soon as it's made, and shows what the client entered", async () => {
    const caseId = await make(NOTE);
    expect(jobs).to.have.length(1);
    expect((await read(caseId)).status).to.equal("RUNNING");
    await run();
    const intake = await read(caseId);
    expect(intake.status).to.equal("READY");
    expect(intake.summary).to.include("15 September 2026");
    expect(formItems(intake)).to.have.length(5);
    expect(intake.people.map(p => [p.name, p.kind])).to.deep.equal([["Dana Holt", "opponent"]]);
    // One read is enough: nothing changed since.
    expect(jobs).to.be.empty;
  });

  it("isn't read without a note, or without the client's consent to AI", async () => {
    await make();
    consent = false;
    const caseId = await make(NOTE);
    expect(jobs).to.be.empty;
    expect((await read(caseId)).status).to.equal("EMPTY");
  });

  it("is made all the same when the reading can't start", async () => {
    stub(ConsentSvc, "mayRunAi", async () => { throw new Error("unavailable"); });
    expect(await make(NOTE)).to.be.a("string");
  });

  it("gives a name in the note to the redaction before a lawyer accepts", async () => {
    const caseId = await make(NOTE);
    await run();
    const stored = (await ClientIntakeRepo.find(caseId))!.data as unknown as CaseIntake;
    expect(redactionPeople([], stored.people, "someone").map(p => p.name)).to.include("Dana Holt");
  });

  it("stops showing what the note said before an edit, and reads the new one", async () => {
    const caseId = await make(NOTE);
    await run();
    await ClientCaseSvc.update(scope.workspace, scope.userId, caseId, { notes: "What happened: I moved out." }, { refreshIntake: false });
    const before = await read(caseId);
    expect(before.status).to.equal("STALE");
    expect(formItems(before)).to.be.empty;
    expect(before.people).to.be.empty;
    output = { facts: [{ text: "I moved out.", sources: ["F1"] }] };
    await ClientIntakeSvc.scheduleAuto(caseId, scope.userId, "case-details");
    await run();
    const after = await read(caseId);
    expect(formItems(after).map(i => i.text)).to.deep.equal(["I moved out."]);
    expect(after.goals).to.be.empty;
  });

  const editNote = (caseId: string) => ClientCaseSvc.update(scope.workspace, scope.userId, caseId, { notes: "What happened: I moved out." }, { refreshIntake: false });
  const hidden = async (caseId: string) => {
    const stored = (await ClientIntakeRepo.find(caseId))!;
    return redactionPeople([], (stored.data as unknown as CaseIntake).people, "someone", stored.redactionAliases).map(p => p.name);
  };

  it("keeps hiding a name after the note is edited, whoever else named it", async () => {
    const caseId = await make(NOTE);
    await run();
    await editNote(caseId);
    expect(await hidden(caseId)).to.include("Dana Holt");

    const both = await make(NOTE);
    await say(both, "Dana Holt shouted at me.");
    output = { ...READING, people: [{ name: "Dana Holt", role: "landlord", kind: "opponent", sources: ["F1", "M1"] }] };
    await run();
    await editNote(both);
    const people = (await read(both)).people;
    expect(people.map(p => [p.name, p.sources.map(s => s.kind)])).to.deep.equal([["Dana Holt", ["CLIENT"]]]);
    expect(await hidden(both)).to.include("Dana Holt");
  });

  it("lists the other side entered on the form once, and keeps them after the note is edited", async () => {
    const caseId = await make(NOTE, [{ name: "Dana Holt", role: "Opposing party" }]);
    await run();
    expect((await read(caseId)).people.map(p => [p.name, p.sources.length])).to.deep.equal([["Dana Holt", 1]]);
    await editNote(caseId);
    const intake = await read(caseId);
    expect(intake.formFields.opponents!.map(p => p.name)).to.deep.equal(["Dana Holt"]);
    expect(intake.formFields.missing).not.to.include("parties");
    // Not listed as superseded: that would hide the party from the lawyer.
    expect((await ClientIntakeRepo.find(caseId))!.redactionAliases).not.to.include("Dana Holt");
  });

  it("keeps the other side whatever way the note spells their name", async () => {
    for (const [party, named] of [["Acme", "Acme Ltd"], ["한빛물류", "(주)한빛물류"], ["Kang Man-ho", "Kang Man ho"]]) {
      const note = `What happened: ${named} let me go.`;
      output = { people: [{ name: named, role: "employer", kind: "opponent", sources: ["F1"] }] };
      const caseId = await make(note, [{ name: party!, role: "Opposing party" }]);
      await run();
      const intake = await read(caseId);
      expect(intake.formFields.opponents!.map(p => p.name)).to.deep.equal([named]);
      expect(intake.people[0]!.sources).to.have.length(1);
      expect(await hidden(caseId)).to.include(named);
      await editNote(caseId);
      expect((await read(caseId)).formFields.opponents).to.have.length(1);
    }
  });

  it("keeps hiding a name the note still gives when the party is taken off the form", async () => {
    const caseId = await make(NOTE, [{ name: "Dana Holt", role: "Opposing party" }]);
    await run();
    await ClientCaseSvc.update(scope.workspace, scope.userId, caseId, { others: [] } as any, { refreshIntake: false });
    expect(await hidden(caseId)).to.include("Dana Holt");
  });

  it("never treats a party just added to the form as superseded", async () => {
    const caseId = await make(NOTE);
    await run();
    await ClientCaseSvc.update(scope.workspace, scope.userId, caseId, { notes: "What happened: I moved out.", others: [{ name: "Dana Holt", role: "Opposing party" }] } as any, { refreshIntake: false });
    expect((await ClientIntakeRepo.find(caseId))!.redactionAliases).not.to.include("Dana Holt");
  });

  it("checks open questions and document claims against the note", async () => {
    output = { ...READING, missing: [{ question: "When does the tribunal sit?", why: "" }] };
    await make(NOTE);
    await run();
    expect(prompts.find(p => p.includes("Verify each proposed claim"))).to.include(JSON.stringify(formNoteText(NOTE)).slice(1, -1));
  });

  it("writes a Korean form's file in Korean", async () => {
    await make("What happened: 해고\n\nWhat I want: 복직");
    await run();
    expect(prompts[0]).to.include("in Korean, whatever language");
  });

  it("keeps an unchanged note's items when a later read omits them, and drops one the client withdrew in the chat", async () => {
    const caseId = await make(NOTE);
    await run();
    const message = await say(caseId, "The deadline is not real, ignore it.");
    output = { facts: [{ text: "The client said the deadline is not real.", sources: ["M1"] }] };
    withdrawn = items => items.filter(i => i.text === "Tribunal deadline").map(i => ({ id: i.id, quote: message.content }));
    await ClientIntakeSvc.scheduleAuto(caseId, scope.userId, "chat");
    await run();
    const intake = await read(caseId);
    expect(intake.deadlines).to.be.empty;
    expect(intake.goals.map(g => g.text)).to.deep.equal(["I want my deposit of £900 back."]);
    expect(intake.timeline).to.have.length(1);
  });

  it("reads an older file once more when the case has a note, and never again after", async () => {
    const caseId = await make(NOTE);
    await run();
    const row = await prisma.caseClientIntake.findUniqueOrThrow({ where: { caseId } });
    await prisma.caseClientIntake.update({ where: { caseId }, data: { data: { ...(row.data as object), wording: 2 } } });
    // It still holds, so nothing that needs a current file is refused before then.
    expect((await read(caseId)).status).to.equal("READY");
    expect((await ClientIntakeSvc.get(scope.workspace, caseId, scope.userId)).status).to.equal("RUNNING");
    expect(jobs).to.have.length(1);
    await run();
    await ClientIntakeSvc.get(scope.workspace, caseId, scope.userId);
    expect(jobs).to.be.empty;
    const plain = await make();
    await prisma.caseClientIntake.create({ data: { caseId: plain, data: { ...(row.data as object), facts: [], goals: [], timeline: [], deadlines: [], concerns: [], people: [], storySoFar: [], wording: 2 } } });
    const stored = await ClientIntakeRepo.findCaseForIntake(plain);
    await prisma.caseClientIntake.update({ where: { caseId: plain }, data: { fingerprint: await fingerprintOf(stored!, null) } });
    await ClientIntakeSvc.get(scope.workspace, plain, scope.userId);
    expect(jobs).to.be.empty;
  });

  describe("in the Interview", () => {
    async function ask(caseId: string, text: string) {
      const { id } = await openConversation(scope, randomUUID(), caseId);
      return sendConversationTurn(scope, id, { id: randomUUID(), text, documentIds: [] } as any, caseId);
    }

    it("has the form's facts from the first reply", async () => {
      const caseId = await make(NOTE);
      await run();
      await ask(caseId, "Hello, what do you need from me?");
      expect(seen.known.goals).to.deep.equal(["I want my deposit of £900 back."]);
      expect(seen.known.deadlines).to.deep.equal(["Tribunal deadline"]);
      expect(seen.known.provenance.find((p: any) => p.claim === "Tribunal deadline").sources[0].author).to.equal("CASE_DETAILS");
      expect(seen.known).not.to.have.property("clientWroteOnCaseForm");
    });

    it("has the form's own words until it's read", async () => {
      const caseId = await make(NOTE);
      await ask(caseId, "Hello, what do you need from me?");
      expect(seen.known.clientWroteOnCaseForm).to.equal(formNoteText(NOTE));
    });

    it("has the form's own words on an older file that was read without them", async () => {
      const caseId = await make(NOTE);
      output = { questionsForLawyer: [], missing: [{ question: "Who is it about?", why: "" }] };
      await run();
      await ask(caseId, "Hello");
      expect(seen.known).not.to.have.property("clientWroteOnCaseForm");
      const row = await prisma.caseClientIntake.findUniqueOrThrow({ where: { caseId } });
      await prisma.caseClientIntake.update({ where: { caseId }, data: { data: { ...(row.data as object), wording: 2 } } });
      await ask(caseId, "Hello again");
      expect(seen.known.clientWroteOnCaseForm).to.equal(formNoteText(NOTE));
    });

    it("replaces an amount from the form when the client corrects it", async () => {
      output = { ...READING, facts: [{ text: "The deposit was £900.", sources: ["F1"] }] };
      const caseId = await make(NOTE);
      await run();
      proposed = { connection: "current", reply: "Noted.", suggestions: [], edits: [{ detail: "goal", value: "I want my deposit of £950 back.",
        evidence: "I want my deposit of £950 back.", replace: { before: "£900", after: "£950" } }] };
      const text = "I want my deposit of £950 back.";
      await ask(caseId, text);
      const intake = await read(caseId);
      expect(intake.goals.map(g => g.text)).to.deep.equal(["I want my deposit of £950 back."]);
      expect(intake.facts.map(f => f.text)).to.deep.equal(["The deposit was £950."]);
    });

    it("removes the exact fact from the form that a correction replaces", async () => {
      output = { facts: [{ text: "I am worried about my mortgage.", sources: ["F1"] }] };
      const caseId = await make(NOTE);
      await run();
      proposed = { connection: "current", reply: "Noted.", suggestions: [], edits: [{ detail: "fact", value: "My mortgage is paid off.", evidence: "My mortgage is paid off.",
        previous: { messageId: FORM_NOTE_ID, quote: "I am worried about my mortgage." } }] };
      let claims: any[] = [];
      review = data => {
        claims = data.priorClientFacts;
        return { accepted: [0], replacements: [{ edit: 0, claim: claims.findIndex(c => c.messageId === FORM_NOTE_ID) }] };
      };
      await ask(caseId, "My mortgage is paid off.");
      expect(claims.map(c => c.messageId)).to.include(FORM_NOTE_ID);
      expect((await read(caseId)).facts.map(f => f.text)).to.deep.equal(["My mortgage is paid off."]);
    });
  });
});
