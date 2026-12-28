import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { after, before, beforeEach, describe, it } from "mocha";
import type { NextFunction, Request, Response } from "express";
import supertest from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import HttpError from "../src/utils/http-error";
import AccountLimitsSvc from "../src/services/account-limits.service";
import EngagementAiBudgetSvc from "../src/services/engagement-ai-budget.service";
import * as chatWonder from "../src/utils/chatWonder";
import AiGenerationQueue, { type QueuedAiGenerationJob } from "../src/queues/ai-generation.queue";
import ConsentSvc from "../src/services/consent.service";
import TraceSvc from "../src/services/trace.service";
import TraceTranslationSvc from "../src/services/trace-translation.service";
import TraceRepo from "../src/repositories/trace.repository";
import { withAppLanguage } from "../src/context/app-language";

const database = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(database.hostname) && /^\/qa_195_[a-z0-9_]+$/.test(database.pathname);
const inApp = <T>(language: string | undefined, run: () => Promise<T>) => new Promise<T>((resolve, reject) =>
  withAppLanguage({ headers: { "x-app-language": language } } as unknown as Request, {} as Response, (() => { run().then(resolve, reject); }) as NextFunction));

(isolated ? describe : describe.skip)("AI Reasoning runs in the app's language, in an isolated database (#943)", () => {
  const restore: (() => void)[] = [];
  const stub = (obj: object, key: string, value: unknown) => {
    const target = obj as Record<string, unknown>, original = target[key];
    target[key] = value;
    restore.push(() => { target[key] = original; });
  };
  const queued: QueuedAiGenerationJob[] = [];
  const asked: string[][] = [];
  let answer: (text: string) => string | undefined;
  let consent: boolean;
  let userId: string, organizationId: string, caseId: string, turnId: string;

  const seed = async (code: "KR" | "UK" | "PH") => {
    const suffix = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code }, create: { code, name: code }, update: {} });
    userId = (await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id } })).id;
    const organization = await prisma.organization.create({ data: { createdById: userId, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
    caseId = (await prisma.case.create({ data: { userId, organizationId: organization.id, caseName: "Deposit" } })).id;
    organizationId = organization.id;
    turnId = randomUUID();
  };
  const add = (summary: string, over: object = {}) => TraceRepo.insertEvent({ consultationId: null, caseId, organizationId: null, source: "chat", turnId, userId,
    sessionId: "s", type: "action", summary, createdAt: new Date(Date.now() - 3600_000), ...over });
  const open = async (language?: string, afterSeq?: number) => {
    const { events, translation } = await inApp(language, () => TraceSvc.listTurnEvents(caseId, userId, turnId, afterSeq));
    return [events.map((e) => e.summary), translation];
  };
  const run = async () => { const job = queued.shift()!; await TraceTranslationSvc.runQueued(job.caseId, job.userId, job.turnId, job.traceTranslationStartedAt, job.language); };

  before(() => {
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    stub(chatWonder, "callChatWonderRest", async (prompt: string) => {
      const lines = JSON.parse(prompt.slice(prompt.lastIndexOf("\n{") + 1)) as Record<string, string>;
      asked.push(Object.values(lines));
      return { response: JSON.stringify(Object.fromEntries(Object.entries(lines).map(([k, line]) => [k, answer(line)]))) };
    });
    stub(AiGenerationQueue, "enqueue", (job: QueuedAiGenerationJob) => { queued.push(job); });
    stub(ConsentSvc, "mayRunAi", async () => consent);
  });
  after(() => { while (restore.length) restore.pop()!(); });
  beforeEach(async () => {
    queued.length = asked.length = 0;
    consent = true;
    answer = (text) => `번역된 단계입니다 “${text}”`;
    await seed("KR");
  });

  it("translates an English run once, then switches back and forth with no AI call", async () => {
    await add("Read the lease.");
    await add("Read the lease.");
    await add("계약서를 확인했습니다.");
    assert.deepEqual(await open("ko"), [["Read the lease.", "Read the lease.", "계약서를 확인했습니다."], "PENDING"]);
    await open("ko");
    assert.equal(queued.length, 1);
    await run();
    assert.deepEqual(asked, [["Read the lease."]]);
    const korean = [["번역된 단계입니다 “Read the lease.”", "번역된 단계입니다 “Read the lease.”", "계약서를 확인했습니다."], undefined];
    assert.deepEqual(await open("ko"), korean);

    answer = () => "Checked the contract.";
    assert.equal((await open("en"))[1], "PENDING");
    await run();
    assert.deepEqual(await open("en"), [["Read the lease.", "Read the lease.", "Checked the contract."], undefined]);
    assert.deepEqual(await open("ko"), korean);
    assert.deepEqual([queued.length, asked.length], [0, 2]);
  });

  it("shows the English a Korean run was made from with no AI call", async () => {
    await add("계약서를 읽었습니다.", { summaryLanguage: "ko", translations: { en: "Read the lease." } });
    assert.deepEqual(await open("en"), [["Read the lease."], undefined]);
    assert.deepEqual(await open("ko"), [["계약서를 읽었습니다."], undefined]);
    assert.equal(queued.length, 0);
  });

  it("shows a live run's steps as they come and translates it once it is finished", async () => {
    await add("Read the lease.", { createdAt: new Date() });
    assert.deepEqual(await open("ko"), [["Read the lease."], "PENDING"]);
    assert.equal(queued.length, 0);
    await add("The lease settles it.\n\nSources behind it:\n• Lease — clause", { type: "explanation", createdAt: new Date() });
    const [steps, status] = await open("ko");
    assert.deepEqual([steps![1], status, queued.length], ["The lease settles it.\n\n근거 자료:\n• Lease — clause", "PENDING", 1]);
  });

  it("keeps a step that won't translate as saved, and waits before retrying a failure", async () => {
    await add("Read the lease.");
    answer = (text) => text;
    await open("ko");
    await run();
    assert.deepEqual([await open("ko"), queued.length, asked.length], [[["Read the lease."], undefined], 0, 2]);

    turnId = randomUUID();
    await add("Read the deed.");
    answer = () => { throw new Error("timed out"); };
    await open("ko");
    await assert.rejects(run());
    assert.deepEqual([await open("ko"), queued.length], [[["Read the deed."], "FAILED"], 0]);
    await prisma.aiGenerationJob.updateMany({ where: { subjectId: `${turnId}:ko` }, data: { finishedAt: new Date(Date.now() - 6 * 60_000) } });
    assert.deepEqual([(await open("ko"))[1], queued.length], ["PENDING", 1]);
  });

  it("starts nothing without AI consent, without a language, or when nothing new was asked for", async () => {
    await add("Read the lease.");
    consent = false;
    assert.deepEqual(await open("ko"), [["Read the lease."], undefined]);
    consent = true;
    assert.deepEqual(await open(), [["Read the lease."], undefined]);
    assert.deepEqual(await open("ko", 2 ** 31 - 1), [[], undefined]);
    assert.equal(queued.length, 0);
  });

  it("starts nothing for a reader who may not spend AI, who still reads the run", async () => {
    await add("Read the lease.");
    const refused = async () => { assert.deepEqual([await open("ko"), queued.length], [[["Read the lease."], undefined], 0]); };
    await prisma.user.update({ where: { id: userId }, data: { previewOnly: true } });
    await refused();
    await prisma.user.update({ where: { id: userId }, data: { previewOnly: false, freeCreditUsd: 0 } });
    await refused();
    await prisma.user.update({ where: { id: userId }, data: { freeCreditUsd: null } });
    for (const [svc, check] of [[AccountLimitsSvc, "assertAccountHasBudget"], [EngagementAiBudgetSvc, "assertHasBudget"]] as const) {
      stub(svc, check, async () => { throw new HttpError("spent", 403); });
      await refused();
      restore.pop()!();
    }
    assert.equal((await open("ko"))[1], "PENDING");
  });

  it("translates for two members in two languages at once, and never another case's run", async () => {
    await add("Read the lease.");
    await add("계약서를 확인했습니다.");
    await Promise.all([open("ko"), open("en")]);
    assert.deepEqual(queued.map((job) => job.language).sort(), ["en", "ko"]);
    answer = (text) => (text === "Read the lease." ? "계약서를 읽었습니다." : "Checked the contract.");
    await Promise.all([run(), run()]);
    assert.deepEqual([await open("ko"), await open("en")], [[["계약서를 읽었습니다.", "계약서를 확인했습니다."], undefined], [["Read the lease.", "Checked the contract."], undefined]]);
    const run1 = turnId;
    await seed("KR");
    turnId = run1;
    assert.deepEqual([await open("ko"), queued.length], [[[], undefined], 0]);
  });

  it("asks again in smaller pieces when a reply can't be used", async () => {
    for (const n of ["one", "two", "three", "four"]) await add(`Read file ${n}.`);
    let calls = 0;
    answer = () => { if (++calls === 1) throw new Error("cut off"); return "파일을 읽었습니다."; };
    await open("ko");
    await run();
    assert.deepEqual([asked.map((texts) => texts.length), (await open("ko"))[1]], [[4, 2, 2], undefined]);
  });

  it("answers GET /trace/turns/:turnId in the app's language on KR only", async () => {
    const get = async (language: string) => (await supertest(app).get(`/api/my-cases/${caseId}/trace/turns/${turnId}`)
      .set({ Authorization: `Bearer ${loginToken(userId, false).accessToken}`, "X-Organization-Id": organizationId, "X-App-Language": language }).expect(200)).body;
    const korean = { summaryLanguage: "ko", translations: { en: "Read the lease." } };
    await add("계약서를 읽었습니다.", korean);
    assert.equal((await get("en")).events[0].summary, "Read the lease.");
    assert.equal((await get("ko")).events[0].summary, "계약서를 읽었습니다.");
    await seed("UK");
    await add("계약서를 읽었습니다.", korean);
    const body = await get("en");
    assert.deepEqual(body, { events: [{ seq: body.events[0].seq, type: "action", summary: "계약서를 읽었습니다.", userId, createdAt: body.events[0].createdAt }] });
  });

  it("numbers a run with no question in the app's language", async () => {
    await add("Read the lease.");
    const title = async (language?: string) => (await inApp(language, () => TraceSvc.listTurns(caseId, userId)))[0]!.title;
    assert.deepEqual([await title("ko"), await title("en"), await title()], ["질문 1", "Turn 1", "Turn 1"]);
  });

  for (const code of ["UK", "PH"] as const) it(`leaves ${code} as it was`, async () => {
    await seed(code);
    await add("Read the lease.\n\nSources behind it:\n• Lease — clause", { type: "explanation" });
    for (const language of ["ko", "en", "tl"]) assert.deepEqual(await open(language), [["Read the lease.\n\nSources behind it:\n• Lease — clause"], undefined]);
    const { events } = await inApp("ko", () => TraceSvc.listTurnEvents(caseId, userId, turnId));
    assert.deepEqual(Object.keys(events[0]!).sort(), ["createdAt", "seq", "summary", "type", "userId"]);
    assert.equal(queued.length, 0);
  });
});
