import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "mocha";
import type { NextFunction, Request, Response } from "express";
import prisma from "../src/lib/prisma";
import * as chatWonder from "../src/utils/chatWonder";
import AiGenerationQueue, { type QueuedAiGenerationJob } from "../src/queues/ai-generation.queue";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import ConsentSvc from "../src/services/consent.service";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import ClientCaseSummarySvc from "../src/services/client-case-summary.service";
import ClientIntakeSvc, { fingerprintOf } from "../src/services/client-intake.service";
import ClientIntakeTranslationSvc from "../src/services/client-intake-translation.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import CaseAreaSvc from "../src/services/case-area.service";
import { storyTitle } from "../src/utils/client-intake-extract";
import { sealIntakeMessageContent } from "../src/utils/intake-message-content";
import { withAppLanguage } from "../src/context/app-language";
import { INTAKE_SOURCE_VALIDATION_VERSION } from "../src/utils/intake-document-provenance";
import type { CaseIntake } from "../src/types/client-intake";

const database = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/qa_195_[a-z0-9_]+$/.test(database.pathname);
const inApp = <T>(language: string, run: () => Promise<T>) => new Promise<T>((resolve, reject) =>
  withAppLanguage({ headers: { "x-app-language": language } } as unknown as Request, {} as Response, (() => { run().then(resolve, reject); }) as NextFunction));

(isolated ? describe : describe.skip)("the KR Overview in the app's language, in an isolated database (#932)", () => {
  const restore: (() => void)[] = [];
  const stub = (obj: object, key: string, value: unknown) => {
    const target = obj as Record<string, unknown>, original = target[key];
    target[key] = value;
    restore.push(() => { target[key] = original; });
  };
  const queued: QueuedAiGenerationJob[] = [];
  const prompts: string[] = [];
  const sourced = [{ kind: "CASE_DETAILS" as const, messageId: null, documentId: null, documentName: null, page: null }];
  let answer: (line: string) => string | undefined;
  let workspace: ClientWorkspace, userId: string, caseId: string;

  const run = async () => { const job = queued.shift()!; await ClientIntakeTranslationSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt, job.language); };
  const open = (language: string) => inApp(language, () => ClientIntakeSvc.get(workspace, caseId, userId));
  const title = (language: string) => inApp(language, async () => [(await ClientCaseSvc.get(workspace, caseId)).title, (await ClientCaseSvc.list(workspace)).find(c => c.id === caseId)!.title]);
  const saveFile = async (summary: string) => {
    const source = (await ClientIntakeRepo.findCaseForIntake(caseId))!;
    const prior = await ClientIntakeRepo.find(caseId);
    const file = { storyLanguage: "en", generatedAt: null, status: "READY", sourceValidationVersion: INTAKE_SOURCE_VALIDATION_VERSION, updates: { allowed: true, leftToday: 5 },
      summary, people: [], timeline: [{ id: "e", text: "The client was transferred.", date: "2026-03-02", datePrecision: "DAY", sources: sourced }], facts: [], goals: [], concerns: [],
      questionsForLawyer: [], deadlines: [], missing: [{ id: "m", question: "Who approved it?", why: "" }], conflicts: [], storySoFar: [], completeness: null,
      formFields: { parties: [], witnesses: [], typeOfAction: [], venue: "Pangyo", timeline: [], clientGoals: [], relationship: [], roleAndTerms: [], reasonGiven: [], missing: [] } } as unknown as CaseIntake;
    assert.equal(await ClientIntakeRepo.saveResult(caseId, { data: file, fingerprint: await fingerprintOf(source, null), messageDigests: {}, summaryDocumentIds: [] }, prior), true);
  };

  before(async () => {
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    stub(chatWonder, "callChatWonderRest", async (prompt: string) => {
      prompts.push(prompt);
      const lines = JSON.parse(prompt.slice(prompt.lastIndexOf("\n{") + 1)) as Record<string, string>;
      return { response: JSON.stringify(Object.fromEntries(Object.entries(lines).map(([k, line]) => [k, answer(line)]))) };
    });
    stub(AiGenerationQueue, "enqueue", (job: QueuedAiGenerationJob) => { queued.push(job); });
    stub(ConsentSvc, "mayRunAi", async () => true);
  });
  after(() => { while (restore.length) restore.pop()!(); });

  beforeEach(async () => {
    queued.length = prompts.length = 0;
    answer = line => `번역(${line})`;
    const suffix = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code: "KR" }, create: { code: "KR", name: "KR" }, update: {} });
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id } });
    userId = user.id;
    stub(ClientCaseSvc, "workspaceFor", async () => workspace);
    const organization = await prisma.organization.create({ data: { createdById: user.id, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
    workspace = { id: organization.id, role: "OWNER", tenantCode: "KR" };
    caseId = (await prisma.case.create({ data: { userId, organizationId: organization.id, caseName: "Workplace harassment" } })).id;
    await saveFile("The client reports harassment.");
  });

  it("translates once, then switches back and forth with no AI call, and only for the app", async () => {
    const before = (await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).updatedAt.getTime();
    await ClientCaseRepo.saveTitleTranslations(caseId, { source: "Workplace harassment", en: "Workplace harassment", ko: "직장 내 괴롭힘" });
    assert.equal((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).updatedAt.getTime(), before);

    const waiting = await open("ko");
    assert.deepEqual([waiting.status, waiting.translation, waiting.summary], ["READY", "PENDING", "The client reports harassment."]);
    await open("ko");
    assert.equal(queued.length, 1);
    await run();
    const korean = await open("ko");
    assert.deepEqual([korean.status, korean.translation, korean.summary, korean.formFields.venue, korean.missing[0]!.question],
      ["READY", undefined, "번역(The client reports harassment.)", "번역(Pangyo)", "번역(Who approved it?)"]);
    assert.deepEqual([korean.timeline[0]!.id, korean.timeline[0]!.date, korean.timeline[0]!.sources], ["e", "2026-03-02", sourced]);
    assert.deepEqual(await title("ko"), ["직장 내 괴롭힘", "직장 내 괴롭힘"]);

    const english = await open("en");
    assert.deepEqual([english.summary, english.translation], ["The client reports harassment.", undefined]);
    assert.deepEqual(await title("en"), ["Workplace harassment", "Workplace harassment"]);
    await open("ko");
    assert.deepEqual([queued.length, prompts.length], [0, 1]);

    // The interview, the lawyer's side and the downloads go on reading it as it was written.
    await inApp("ko", async () => {
      const { intake } = await ClientIntakeSvc.getWithSource(workspace, caseId);
      assert.equal(intake.summary, "The client reports harassment.");
      assert(!JSON.stringify((await ClientIntakeRepo.find(caseId))!.data).includes("번역"));
      const { summary } = await (ClientCaseSummarySvc as any).snapshot(workspace, caseId, "story");
      assert(!JSON.stringify(summary).includes("번역"));
    });
  });

  it("drops the translation when the case is read again, and one that finishes late is not saved to the new file", async () => {
    await open("ko");
    await run();
    await saveFile("The client reports harassment and a transfer.");
    assert.equal((await open("ko")).translation, "PENDING");
    answer = line => line;
    const late = async () => { await saveFile("A third reading."); };
    stub(chatWonder, "callChatWonderRest", async (prompt: string) => {
      await late();
      const lines = JSON.parse(prompt.slice(prompt.lastIndexOf("\n{") + 1)) as Record<string, string>;
      return { response: JSON.stringify(Object.fromEntries(Object.entries(lines).map(([k, line]) => [k, `번역(${line})`]))) };
    });
    await run();
    restore.pop()!();
    const reopened = await open("ko");
    assert.deepEqual([reopened.summary, reopened.translation, queued.length], ["A third reading.", "PENDING", 1]);
  });

  it("keeps a line that won't translate as written without asking for ever, and waits before retrying a failure", async () => {
    answer = line => (line === "Pangyo" ? undefined : `번역(${line})`);
    await open("ko");
    await run();
    const shown = await open("ko");
    assert.deepEqual([shown.formFields.venue, shown.summary, shown.translation, queued.length], ["Pangyo", "번역(The client reports harassment.)", undefined, 0]);

    // Even when it is the only line asked for.
    await ClientCaseRepo.saveTitleTranslations(caseId, { source: "Workplace harassment", en: "Workplace harassment" });
    answer = line => line; // Still in English.
    await open("ko");
    await run();
    assert.deepEqual([(await open("ko")).translation, (await title("ko"))[0], queued.length], [undefined, "Workplace harassment", 0]);

    await saveFile("Another reading.");
    answer = () => { throw new Error("timed out"); };
    await open("ko");
    await assert.rejects(run());
    const failed = await open("ko");
    assert.deepEqual([failed.translation, failed.status, failed.summary, queued.length], ["FAILED", "READY", "Another reading.", 0]);
    await prisma.aiGenerationJob.updateMany({ where: { subjectId: caseId, kind: "clientIntakeTranslation" }, data: { finishedAt: new Date(Date.now() - 6 * 60_000) } });
    assert.equal((await open("ko")).translation, "PENDING");
  });

  it("saves what came back when one call fails, and asks for the rest alone next time", async () => {
    const long = `The client reports harassment. ${"It went on. ".repeat(600)}`.trim();
    await saveFile(long);
    answer = line => { if (line === long) throw new Error("timed out"); return `번역(${line})`; };
    await open("ko");
    await assert.rejects(run());
    const partly = await open("ko");
    assert.deepEqual([partly.translation, partly.summary, partly.formFields.venue], ["FAILED", long, "번역(Pangyo)"]);
    await prisma.aiGenerationJob.updateMany({ where: { subjectId: caseId, kind: "clientIntakeTranslation" }, data: { finishedAt: new Date(Date.now() - 6 * 60_000) } });
    answer = line => `번역(${line})`;
    prompts.length = 0;
    await open("ko");
    await run();
    assert.equal(prompts.length, 1);
    assert(!prompts[0]!.includes("Pangyo"));
    assert.deepEqual([(await open("ko")).translation, (await open("ko")).summary], [undefined, `번역(${long})`]);
  });

  it("lets go when the job can't be queued", async () => {
    stub(AiGenerationQueue, "enqueue", () => { throw new Error("no queue"); });
    const shown = await open("ko");
    restore.pop()!();
    assert.deepEqual([shown.translation, shown.summary], ["FAILED", "The client reports harassment."]);
    assert.equal((await prisma.aiGenerationJob.findFirstOrThrow({ where: { subjectId: caseId, kind: "clientIntakeTranslation" } })).status, "FAILED");
  });

  it("fills in a suggested title's missing language, and leaves a title the client typed alone", async () => {
    await ClientCaseRepo.saveTitleTranslations(caseId, { source: "Workplace harassment", en: "Workplace harassment" });
    await open("ko");
    await run();
    assert.equal((await title("ko"))[0], "번역(Workplace harassment)");
    // The app sends the whole form back: the title it was shown isn't a new one.
    await inApp("ko", () => ClientCaseSvc.update(workspace, userId, caseId, { title: "번역(Workplace harassment)", where: "Seoul" }, { refreshIntake: false }));
    assert.equal((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).caseName, "Workplace harassment");
    await ClientCaseSvc.update(workspace, userId, caseId, { title: "My case" }, { refreshIntake: false });
    assert.deepEqual([await title("ko"), await title("en")], [["My case", "My case"], ["My case", "My case"]]);
    await ClientCaseRepo.saveTitleTranslations(caseId, { source: "Workplace harassment", ko: "늦은 제목" });
    assert.equal((await title("ko"))[0], "My case");
  });

  it("stores a suggested title in both languages when the story is first read", async () => {
    const story = "My manager moved me to another team after I complained.";
    await prisma.caseClientIntake.delete({ where: { caseId } });
    await prisma.case.update({ where: { id: caseId }, data: { caseName: storyTitle(story), caseAreas: ["OTHER"], clientCaseAreas: ["OTHER"] } });
    await prisma.intakeMessage.create({ data: { caseId, userId, role: "user", content: sealIntakeMessageContent(story) } });
    stub(CaseAreaSvc, "listActive", async () => [{ code: "EMPLOYMENT", name: "Employment" }]);
    stub(chatWonder, "callChatWonderRest", async (prompt: string) => ({ response: prompt.includes("suggestedTitleAlso")
      ? JSON.stringify({ summary: "The client was moved to another team.", suggestedTitle: "Transfer after a complaint", suggestedTitleAlso: "문제 제기 후 전보", suggestedAreas: [] }) : "{}" }));
    let startedAt!: Date;
    await AiGenerationLockSvc.begin(caseId, "clientIntake", undefined, at => { startedAt = at; });
    await ClientIntakeSvc.runQueued(caseId, userId, startedAt.toISOString(), "en").finally(() => { restore.pop()!(); restore.pop()!(); });
    assert.deepEqual([(await title("en"))[0], (await title("ko"))[0]], ["Transfer after a complaint", "문제 제기 후 전보"]);
  });

  it("does nothing on UK and PH, without consent, or before the first reading", async () => {
    for (const tenantCode of ["UK", "PH"] as const) {
      const intake = await inApp("ko", () => ClientIntakeSvc.get({ ...workspace, tenantCode }, caseId, userId));
      assert.deepEqual([intake.translation, "translation" in intake, intake.summary], [undefined, false, "The client reports harassment."]);
    }
    stub(ConsentSvc, "mayRunAi", async () => false);
    assert.equal((await open("ko")).translation, undefined);
    restore.pop()!();
    await prisma.caseClientIntake.delete({ where: { caseId } });
    assert.deepEqual([(await open("ko")).translation, queued.length], [undefined, 0]);
  });
});
