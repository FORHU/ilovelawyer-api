/** A recording's text is an automatic transcript: a misheard name or number in it isn't a fact or a
 * conflict, and the file isn't whatever its speaker talks about (#919). The AI and AWS are stubbed. */
import { randomUUID } from "crypto";
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import { TranscribeClient } from "@aws-sdk/client-transcribe";
import prisma from "../src/lib/prisma";
import type { CaseIntake, IntakeSource } from "../src/types/client-intake";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientCaseCtrl from "../src/controllers/client-case.controller";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ConsentSvc from "../src/services/consent.service";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import { reviewDocumentClaims } from "../src/services/intake-claim-review";
import { intakeDocumentContext } from "../src/services/intake-document-context";
import { buildIntakePrompt, parseIntakeReply } from "../src/utils/client-intake-extract";
import { retainSourcedIntake } from "../src/utils/client-intake-retention";
import { redactBrief } from "../src/utils/brief-redaction";
import { toAnonymisedIntake } from "../src/utils/client-intake-redaction";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import { buildNotePrompt } from "../src/utils/client-evidence-plan";
import { isPersonName, isRecording, nameForPrompt, RECORDING_LANGUAGES } from "../src/utils/recording";

const model = require("../src/utils/chatWonder");
const context = require("../src/services/intake-document-context");
const config = require("../src/config");
const excerpts = require("../src/utils/case-document-excerpts");
const transcription = require("../src/services/transcription.service");

const LABEL = "automatic transcript of a recording";
const HEARD = "My landlord Kang Mano wants 20,1 pounds for the new flat.";
const passage = (id: string, handle: string, text: string) => ({ id: `${id}-chunk`, caseDocumentId: id, handle, pageNumber: 1, chunkIds: [`${id}-chunk`], text });
const memo = { id: "memo", name: "Voice_story.mp3", extractionRevision: "v1", passages: [passage("memo", "P1", HEARD)] };
const lease = { id: "lease", name: "Lease.pdf", extractionRevision: "v1", passages: [passage("lease", "P2", "Landlord: Kang Man-ho.")] };
const typed = { id: "m", role: "user" as const, text: "My landlord is Kang Man-ho.", at: new Date("2026-12-01") };
const P1 = { passage: "P1", quote: HEARD };
const parse = (reply: object, docs: any[] = [memo, lease]) => parseIntakeReply(JSON.stringify(reply), docs, [typed], [])!;
const promptFor = (documents: any[]) => buildIntakePrompt({ caseDetails: { title: "Deposit", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null },
  parties: [], messages: [typed], documents, documentExcerpts: "", today: "2026-12-01", tenantCode: "KR" });

const restore: (() => void)[] = [];
function stub(object: any, key: string, value: unknown) {
  const own = Object.getOwnPropertyDescriptor(object, key);
  Object.defineProperty(object, key, { configurable: true, enumerable: true, writable: true, value });
  restore.push(() => own ? Object.defineProperty(object, key, own) : delete object[key]);
}

describe("recordings as evidence (#919)", () => {
  afterEach(() => { for (const undo of restore.splice(0).reverse()) undo(); });

  it("are known by type or by name, and labelled for the AI", () => {
    expect([{ name: "a.MP3" }, { name: "a.webm" }, { name: "clip", mimeType: "video/mp4" }].every(isRecording)).to.equal(true);
    expect([{ name: "mp3 receipt.pdf" }, { name: "a.png", mimeType: "image/png" }, {}].some(isRecording)).to.equal(false);
    expect(nameForPrompt(memo)).to.equal(`Voice_story.mp3 (${LABEL}; names and numbers may be misheard)`);
    expect(nameForPrompt(lease)).to.equal("Lease.pdf");
  });

  it("are marked for the intake reader, with nothing added for a case without one", () => {
    const prompt = promptFor([memo, lease]);
    expect(prompt).to.include(`D1: Voice_story.mp3 (${LABEL}`).and.include("D2: Lease.pdf\n").and.include("A misheard name or number is never a conflict");
    expect(promptFor([lease])).not.to.include("transcript of a recording").and.not.include("recording");
  });

  it("are marked for the Interview", async () => {
    stub(excerpts, "buildFactExcerptPack", async () => ({ text: `[memo p.1] ${HEARD}` }));
    const withMemo = await intakeDocumentContext("case", [memo], "chat");
    expect(withMemo).to.include(`D1: Voice_story.mp3 (${LABEL}`).and.include('Call a transcript of a recording "the recording"');
    expect(await intakeDocumentContext("case", [lease], "chat")).not.to.include("recording");
  });

  it("turn a misheard name or amount into something to check, and keep a real conflict", async () => {
    const read = parse({ conflicts: [
      { description: "The landlord is Kang Mano or Kang Man-ho.", sources: ["M1", P1] },
      { description: "Notice was on 5 or 15 November.", sources: ["M1", P1] },
      { description: "The lease names another landlord.", sources: ["M1", { passage: "P2", quote: "Landlord: Kang Man-ho." }] },
      { description: "Unsupported.", sources: ["M1", P1] },
      { description: "The recording, the client and the lease spell the landlord differently.", sources: ["M1", { passage: "P2", quote: "Landlord: Kang Man-ho." }, P1] },
      { description: "Listed as both.", sources: ["M1", P1] },
    ] });
    let prompt = "";
    await reviewDocumentClaims(read, [memo, lease], [typed], async p => {
      prompt = p;
      // The third only cites a written document, so it can't be waved away as misheard.
      return JSON.stringify({ supported: ["2", "3", "6"], misheard: ["1", "3", "5", "6"] });
    }, null, { language: "ko", parties: ["Kang Man-ho"] });
    expect(read.conflicts.map(c => c.description)).to.deep.equal(["Notice was on 5 or 15 November.", "The lease names another landlord.", "Listed as both."]);
    expect(read.missing.map(m => m.question)).to.deep.equal(["녹음에서 확인해 주세요: The landlord is Kang Mano or Kang Man-ho.", "녹음에서 확인해 주세요: The recording, the client and the lease spell the landlord differently."]);
    expect(prompt).to.include(`"author":"Voice_story.mp3 (${LABEL}`).and.include('"misheard":["id"]').and.include("can mishear names and numbers");
    expect(prompt).to.include('{"author":"Names entered on the case","passage":"Kang Man-ho"}').and.include("Landlord: Kang Man-ho.");
  });

  it("leave the check of a case without one as it was", async () => {
    const read = parse({ facts: [{ text: "Kang is the landlord", sources: [{ passage: "P2", quote: "Landlord: Kang Man-ho." }] }] }, [lease, { ...memo, name: "Letter.pdf" }]);
    let prompt = "";
    await reviewDocumentClaims(read, [lease], [typed], async p => { prompt = p; return '{"supported":["1"],"misheard":["1"]}'; }, null, { parties: ["Kang"] });
    expect(prompt).to.include('Return only {"supported":["id"]}.').and.include("Case passages for open questions: []").and.not.include("misheard");
    expect(read.facts).to.have.length(1);
  });

  const earlier = (reply: object) => ({ ...parse(reply), formFields: {} }) as unknown as CaseIntake;
  const retain = (read: ReturnType<typeof parse>, prior: CaseIntake, knewRecordings: boolean) =>
    (retainSourcedIntake(read, prior, new Set(["m"]), [memo, lease], ["m"], null, knewRecordings), read);
  const misheard = { people: [{ name: "Kang Man-ho", role: "landlord", kind: "opponent", sources: ["M1", P1] }], misheardNames: ["Kang Mano"] };

  it("have their own spelling of a name kept for redaction only when they really say it", () => {
    const names = (misheardNames: unknown) => parse({ ...misheard, misheardNames }).misheardNames;
    expect(names(["Kang Mano", "landlord", "Lee Mano", "", null])).to.deep.equal(["Kang Mano"]);
    expect([names("Kang Mano"), names(undefined)]).to.deep.equal([[], []]);
    const words = ["20,1", "20 million", "15 December", "landlord", "Landlord", "The Landlord", "My Former Employer", "집주인", "집주인님", "제 집주인", "Ang May-ari", "de facto", "la Landlord", "the Cruz", "van"];
    expect(words.filter(isPersonName)).to.be.empty;
    const people = ["Kang Mano", "강만오", "김수", "Bank Hapoalim", "Mark", "Mr Landlordson", "Jose Rizal", "Daughtry", "형민", "dela Cruz", "de la Cruz", "van Dijk", "al-Masri", "Juan dela Cruz"];
    expect(people.filter(isPersonName)).to.deep.equal(people);
  });

  it("keep everything an earlier reading had, except an older reader's conflicts", () => {
    const prior = earlier({
      people: [{ name: "Kang Mano", role: "witness", kind: "witness", sources: [P1] }, { name: "Kang Man-ho", role: "landlord", kind: "opponent", sources: ["M1", P1] }],
      facts: [{ text: "Kang Mano saw it.", sources: [P1] }, { text: "I paid the deposit.", sources: ["M1", P1] }],
      conflicts: [{ description: "Date", sources: ["M1", P1] }, { description: "Lease", sources: ["M1", { passage: "P2", quote: "Landlord: Kang Man-ho." }] }],
    });
    for (const [knew, conflicts] of [[true, ["Date", "Lease"]], [false, ["Lease"]]] as const) {
      const read = retain(parse({ facts: [{ text: "New", sources: ["M1"] }] }), prior, knew);
      expect(read.people.map(p => p.name)).to.have.members(["Kang Mano", "Kang Man-ho"]);
      expect(read.facts.map(f => f.text)).to.deep.equal(["New", "Kang Mano saw it.", "I paid the deposit."]);
      expect(read.conflicts.map(c => c.description)).to.deep.equal(conflicts);
    }
  });

  it("never show a lawyer their own spelling of a name before the case is accepted", () => {
    // The right name can be on the case form alone, so nobody is listed here.
    const read = parse({ misheardNames: ["Kang Mano"], missing: [{ question: "Is it Kang Mano?", why: "" }, { question: "Is the amount right?", why: "", recording: true }, { question: "When did you move?", why: "" }] });
    expect(read.missing.map(m => !!m.recording)).to.deep.equal([true, true, false]);
    expect(redactBrief("Whether Mr dela Cruz paid", { people: [{ name: "dela Cruz", label: "a person" }], documentNames: [] })).to.equal("Whether Mr a person paid");
    const brief = toAnonymisedIntake({ ...read, completeness: null } as unknown as CaseIntake, { people: [], documentNames: [] });
    expect(brief.missing.map(m => m.question)).to.deep.equal(["When did you move?"]);
  });

  it("get a note in the third person, a written document one in the client's voice", () => {
    const base = { name: "Voice_story.mp3", category: "Recordings", content: HEARD, fills: null, story: typed.text, language: "en" as const };
    expect(buildNotePrompt({ ...base, recording: true })).to.include("in the third person").and.include("The recording: Voice_story.mp3 (Recordings)").and.not.include("first person");
    expect(buildNotePrompt({ ...base, name: "Lease.pdf" })).to.include("in the first person as the client").and.include("The document: Lease.pdf").and.not.include("recording");
  });

  it("are transcribed in the site's languages", async () => {
    const sent: any[] = [];
    stub(config, "AWS_S3_BUCKET", "bucket");
    stub(TranscribeClient.prototype, "send", async (command: any) => { sent.push(command.input); return {}; });
    for (const languageOptions of [RECORDING_LANGUAGES.KR, RECORDING_LANGUAGES.PH, RECORDING_LANGUAGES.UK, undefined]) {
      await transcription.startTranscribeJob("k/a.mp3", "job", { languageOptions });
    }
    expect(sent.map(i => [i.IdentifyLanguage, i.LanguageOptions, i.LanguageCode])).to.deep.equal([
      [true, ["ko-KR", "en-US"], undefined], [true, ["en-US", "tl-PH"], undefined], [undefined, undefined, "en-GB"], [true, ["en-US", "tl-PH", "ko-KR"], undefined]]);
  });

  describe("on a real case", () => {
    let rejected: string, userId: string, workspace: ClientWorkspace, caseId: string, output: any, jobs: any[], prompts: string[];
    beforeEach(async () => {
      rejected = "conflicts"; userId = randomUUID(); jobs = []; prompts = [];
      await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "Korea" }, update: {} });
      await prisma.caseArea.upsert({ where: { country_code: { country: "KR", code: "HOUSING" } }, create: { country: "KR", code: "HOUSING", name: "Housing", description: "" }, update: {} });
      await prisma.user.create({ data: { id: userId, email: `${userId}@test.invalid`, username: userId, tenant: { connect: { code: "KR" } } } });
      stub(ConsentSvc, "mayRunAi", async () => true);
      stub(AiGenerationQueue, "enqueue", (job: any) => { jobs.push(job); });
      stub(context, "intakeReaderEvidence", async (_id: string, ready: any[]) => ({ context: "", documents: ready.map(d => ({ ...d, passages: [passage(d.id, "P1", HEARD)] })) }));
      stub(DocumentChunkRepo, "findTextsByIds", async (ids: string[]) => ids.map(id => ({ id, caseDocumentId: id.replace("-chunk", ""), pageNumber: 1, chunkText: HEARD })));
      stub(model, "getChatWonderSessionId", async () => "controlled");
      stub(model, "callChatWonderRest", async (prompt: string) => {
        prompts.push(prompt);
        if (prompt.includes("You are organising a client's intake conversation")) return { response: JSON.stringify(output) };
        if (prompt.includes("Verify each proposed claim")) {
          const rows = JSON.parse(prompt.split("\n").at(-1)!);
          return { response: JSON.stringify({ supported: rows.filter((r: any) => r.group !== rejected).map((r: any) => r.id), misheard: rows.filter((r: any) => r.group === "conflicts").map((r: any) => r.id) }) };
        }
        return { response: "{}" };
      });
      workspace = await ClientCaseSvc.workspaceFor(userId, "Test");
      caseId = (await ClientCaseSvc.create(workspace, userId, { title: "Deposit", areas: ["HOUSING"], ukJurisdiction: null, outsideUk: false } as any)).id;
      await prisma.intakeMessage.create({ data: { caseId, role: "user", content: typed.text, userId } });
      await prisma.document.create({ data: { name: "Voice story", mimeType: "audio/mpeg", caseId, organizationId: workspace.id, userId, ragStatus: "READY", extractionRevision: "v1" } as any });
    });
    afterEach(async () => {
      await prisma.document.deleteMany({ where: { userId } });
      await prisma.case.deleteMany({ where: { userId } });
      await prisma.organizationMember.deleteMany({ where: { userId } });
      await prisma.organization.deleteMany({ where: { createdById: userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    });
    async function run() {
      jobs = [];
      await ClientIntakeSvc.scheduleAuto(caseId, userId, "document");
      await ClientIntakeSvc.runQueued(jobs[0].caseId, jobs[0].userId, jobs[0].intakeStartedAt);
      return ClientIntakeSvc.get(workspace, caseId);
    }

    it("a misheard name shows under Still needed, never as a conflict, and the summary ends its sentence", async () => {
      output = { facts: [{ text: HEARD.slice(0, -1), sources: [{ passage: "P1", quote: HEARD.slice(0, -1) }] }],
        conflicts: [{ description: "The landlord is Kang Mano or Kang Man-ho.", sources: ["M1", P1] }] };
      const intake = await run();
      expect(intake.status).to.equal("READY");
      expect(intake.conflicts).to.be.empty;
      expect(intake.missing.map(m => m.question)).to.deep.equal(["Check this in the recording: The landlord is Kang Mano or Kang Man-ho."]);
      expect(intake.summary).to.equal(`${HEARD} 1 file attached.`);
      expect(prompts[0]).to.include(LABEL);
    });

    it("a corrected name stays redacted, reading after reading, and isn't shown to the client's app", async () => {
      output = { ...misheard, facts: [{ text: HEARD, sources: [P1] }] };
      await run();
      output = { facts: [{ text: "The flat is new.", sources: ["M1"] }] };
      await prisma.intakeMessage.create({ data: { caseId, role: "user", content: "It is a new flat.", userId } });
      const intake = await run();
      expect((await ClientIntakeRepo.find(caseId))!.redactionAliases).to.include("Kang Mano");
      expect(intake).not.to.have.property("misheardNames");
      // The client says there really is a Kang Mano.
      output = { people: [{ name: "Kang Mano", role: "brother", kind: "other", sources: ["M3"] }], facts: [{ text: "He has a brother.", sources: ["M1"] }] };
      await prisma.intakeMessage.create({ data: { caseId, role: "user", content: "Kang Mano is his brother.", userId } });
      await run();
      expect((await ClientIntakeRepo.find(caseId))!.redactionAliases).not.to.include("Kang Mano");
    });

    it("a name the check rejects stays redacted too", async () => {
      output = { people: [{ name: "Kang Mano", role: "landlord", kind: "opponent", sources: [P1] }], facts: [{ text: HEARD, sources: [P1] }] };
      output.people.push({ name: "Landlord", role: "landlord", kind: "opponent", sources: [P1] });
      rejected = "people";
      expect((await run()).people).to.be.empty;
      expect((await ClientIntakeRepo.find(caseId))!.redactionAliases).to.deep.equal(["Kang Mano"]);
    });

    it("the check is given the names typed on the case, not ones an AI drafted, in the file's language", async () => {
      await prisma.party.createMany({ data: [{ caseId, name: "Typed Name", designation: "Opposing party", intakeToolDraft: false }, { caseId, name: "Drafted Name", designation: "Opposing party", intakeToolDraft: true }] as any });
      await prisma.intakeMessage.updateMany({ where: { caseId }, data: { content: "집주인은 강만호입니다." } });
      output = { conflicts: [{ description: "이름이 다릅니다.", sources: ["M1", P1] }] };
      expect((await run()).missing[0]!.question).to.equal("녹음에서 확인해 주세요: 이름이 다릅니다.");
      expect(prompts.find(p => p.includes("Verify each proposed claim"))).to.include('"passage":"Typed Name"').and.not.include("Drafted Name");
    });

    it("lists a named landlord once, asks no known year, and shows facts in case wording (#921)", async () => {
      output = { people: [{ name: "landlord", role: "landlord", kind: "opponent", sources: ["M1"] }, { name: "Kang Man-ho", role: "landlord", kind: "opponent", sources: ["M1"] }],
        timeline: [{ text: "Notice", date: "2026-09-15", datePrecision: "DAY", sources: ["M1"] }], missing: [{ question: "What year was 15 September?", why: "" }],
        facts: [{ text: typed.text, display: "The client's landlord is Kang Man-ho.", sources: ["M1"] }] };
      const intake = await run();
      expect(intake.people.map(p => p.name)).to.deep.equal(["Kang Man-ho"]);
      expect(intake.missing).to.be.empty;
      expect(intake.facts[0]!.text).to.equal(typed.text);
      let sent: any;
      await ClientCaseCtrl.intake({ params: { caseId }, user: { userId }, workspace: { organizationId: workspace.id, role: workspace.role, tenantCode: "KR" } } as any, { status: () => ({ json: (body: any) => { sent = body; } }) } as any);
      expect(sent.facts[0].text).to.equal("The client's landlord is Kang Man-ho.");
      // The Interview can file the other side by role again.
      const row = await prisma.caseClientIntake.findUniqueOrThrow({ where: { caseId } });
      const data = row.data as any, role = { ...data.people[0], id: "role", name: "landlord" };
      data.people.push(role); data.formFields.parties.push(role); data.formFields.opponents?.push(role);
      await prisma.caseClientIntake.update({ where: { caseId }, data: { data } });
      const { data: file, redactionAliases } = (await ClientIntakeRepo.find(caseId))! as any;
      expect([file.people, file.formFields.parties, file.formFields.opponents ?? file.people].map(list => list.map((p: any) => p.name))).to.deep.equal([["Kang Man-ho"], ["Kang Man-ho"], ["Kang Man-ho"]]);
      expect(redactionAliases).not.to.include("landlord");
    });

    it("a conflict saved before this goes with the next reading", async () => {
      output = { facts: [{ text: HEARD, sources: [P1] }] };
      await run();
      const row = await prisma.caseClientIntake.findUniqueOrThrow({ where: { caseId } });
      const data = row.data as any;
      const recording: IntakeSource = data.facts[0].sources[0];
      const message = (await prisma.intakeMessage.findFirstOrThrow({ where: { caseId } })).id;
      data.conflicts = [{ id: "old", description: "The uploaded document calls the landlord Kang Mano.", sources: [recording, { kind: "CLIENT", messageId: message, documentId: null, documentName: null, page: null }] }];
      await prisma.caseClientIntake.update({ where: { caseId }, data: { data: { ...data, wording: 3 } } });
      expect((await ClientIntakeSvc.get(workspace, caseId, userId)).conflicts).to.have.length(1);
      await prisma.intakeMessage.create({ data: { caseId, role: "user", content: "He has not paid.", userId } });
      expect((await run()).conflicts).to.be.empty;
    });
  });
});
