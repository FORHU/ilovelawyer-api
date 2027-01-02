import { strict as assert } from "node:assert";
import { after, beforeEach, describe, it } from "mocha";
import * as chatWonder from "../src/utils/chatWonder";
import AiGenerationQueue, { type QueuedAiGenerationJob } from "../src/queues/ai-generation.queue";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import ConsentSvc from "../src/services/consent.service";
import AccountLimitsSvc from "../src/services/account-limits.service";
import EngagementAiBudgetSvc from "../src/services/engagement-ai-budget.service";
import LlmUsageSvc from "../src/services/llm-usage.service";
import AuthRepo from "../src/repositories/auth.repository";
import CaseSnapshotSvc from "../src/services/case-snapshot.service";
import CaseContentTranslationRepo from "../src/repositories/case-content-translation.repository";
import CaseContentTranslationSvc from "../src/services/case-content-translation.service";
import { runWithAppLanguage } from "../src/context/app-language";

const ENGLISH: Record<string, string> = {
  "임대인이 보증금 300만 원을 반환하지 않았습니다.": "The landlord did not return the 3,000,000 won deposit.",
  "보증금 반환 의무": "Duty to return the deposit",
  "임대인이 입증 책임을 집니다": "The landlord bears the burden of proof",
  "2025년 3월 1일 임차인이 입주했습니다.": "The tenant moved in on March 1, 2025.",
  "퇴거 당일의 사진이 없습니다.": "There are no photos from the day of moving out.",
};

const snapshot = () => ({
  outlook: { id: "o1", band: "FAVORABLE", rationale: "임대인이 보증금 300만 원을 반환하지 않았습니다.", drivers: [] },
  findings: [{ id: "f1", category: "KEY_ISSUE", label: "보증금 반환 의무", detail: "임대인이 입증 책임을 집니다", impact: 6, lawyerEditedAt: null }],
  witnesses: [],
  reconstruction: { narrative: "2025년 3월 1일 임차인이 입주했습니다.", narrativeCourt: null, narrativeOpposing: null, gaps: ["퇴거 당일의 사진이 없습니다."], narrativeEditedAt: null },
});

describe("KR Terminal panes are translated once and kept (#962, #963)", () => {
  const restore: (() => void)[] = [];
  const stub = (obj: object, key: string, value: unknown) => {
    const target = obj as Record<string, unknown>, original = target[key];
    target[key] = value;
    restore.push(() => { target[key] = original; });
  };
  let store: Map<string, string>;
  let queued: QueuedAiGenerationJob[];
  let asked: string[][];
  let lock: { status: string; startedAt: Date; finishedAt: Date | null } | null;
  let refreshing: boolean;

  beforeEach(() => {
    while (restore.length) restore.pop()!();
    store = new Map(); queued = []; asked = []; lock = null; refreshing = false;
    stub(CaseContentTranslationRepo, "find", async (_c: string, _l: string, lines: string[]) => new Map(lines.filter((l) => store.has(l)).map((l) => [l, store.get(l)!])));
    stub(CaseContentTranslationRepo, "save", async (_c: string, _l: string, t: Map<string, string>) => { for (const [k, v] of t) store.set(k, v); });
    stub(CaseContentTranslationRepo, "keepOnly", async () => undefined);
    stub(AiGenerationLockSvc, "getStatus", async (subject: string, kind: string) => {
      if (kind === "caseRefresh") return refreshing ? { status: "IN_PROGRESS", startedAt: new Date(), heartbeatAt: new Date() } : null;
      assert.equal(subject, "c1:en");
      return lock;
    });
    stub(AiGenerationLockSvc, "begin", async (_s: string, _k: string, _e: unknown, onStarted: (at: Date) => void) => {
      lock = { status: "IN_PROGRESS", startedAt: new Date(), finishedAt: null };
      onStarted(lock.startedAt);
    });
    stub(AiGenerationLockSvc, "finishWith", async (_s: string, _k: string, fn: () => Promise<unknown>) => {
      try { await fn(); lock = { ...lock!, status: "DONE", finishedAt: new Date() }; } catch (err) { lock = { ...lock!, status: "FAILED", finishedAt: new Date() }; throw err; }
    });
    stub(AiGenerationQueue, "enqueue", (job: QueuedAiGenerationJob) => { queued.push(job); });
    stub(ConsentSvc, "mayRunAi", async () => true);
    stub(AuthRepo, "isPreviewOnly", async () => false);
    stub(AuthRepo, "findFreeCredit", async () => null);
    stub(AccountLimitsSvc, "assertAccountHasBudget", async () => undefined);
    stub(EngagementAiBudgetSvc, "assertHasBudget", async () => undefined);
    stub(LlmUsageSvc, "runInCaseScope", (_c: string, fn: () => Promise<unknown>) => fn());
    stub(CaseSnapshotSvc, "get", async () => snapshot());
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    stub(chatWonder, "callChatWonderRest", async (prompt: string) => {
      const lines = JSON.parse(prompt.slice(prompt.lastIndexOf("\n{") + 1)) as Record<string, string>;
      asked.push(Object.values(lines));
      return { response: JSON.stringify(Object.fromEntries(Object.entries(lines).map(([k, line]) => [k, ENGLISH[line] ?? "This lost its figures"]))) };
    });
  });
  after(() => { while (restore.length) restore.pop()!(); });

  const open = (language: "en" | "ko" | undefined, tenant = "KR") =>
    runWithAppLanguage(language, () => CaseContentTranslationSvc.forApp("c1", "u1", tenant, snapshot(), { side: "LAWYER", userId: "u1", organizationId: "org1", tenantCode: "KR" }));
  const run = async () => {
    const job = queued.shift()!;
    await runWithAppLanguage("en", () => CaseContentTranslationSvc.runQueued(job.caseId, job.userId, job.contentTranslationStartedAt, job.language, job.sharedOutlookWorkspace));
  };

  it("leaves UK, PH, and a request with no app language as they are", async () => {
    for (const shown of [await open("en", "UK"), await open("en", "PH"), await open(undefined)]) {
      assert.deepEqual(shown, snapshot());
    }
    assert.equal(queued.length, 0);
  });

  it("shows the saved text while a translation runs, then the translation, and asks the AI only once", async () => {
    const first = await open("en");
    assert.equal(first.translation, "PENDING");
    assert.equal(first.findings[0]!.label, "보증금 반환 의무");
    assert.deepEqual(queued.map((j) => [j.kind, j.language, j.sharedOutlookWorkspace]), [["caseContentTranslation", "en", { organizationId: "org1", tenantCode: "KR" }]]);

    // Opening again while it runs doesn't queue a second one.
    assert.equal((await open("en")).translation, "PENDING");
    assert.equal(queued.length, 1);

    await run();
    assert.equal(asked.length, 1);
    const shown = await open("en");
    assert.equal(shown.translation, undefined);
    assert.equal(shown.outlook.rationale, "The landlord did not return the 3,000,000 won deposit.");
    assert.equal(shown.findings[0]!.label, "Duty to return the deposit");
    assert.equal(shown.findings[0]!.impact, 6);
    assert.deepEqual(shown.reconstruction.gaps, ["There are no photos from the day of moving out."]);
    // Switching back to Korean needs nothing.
    assert.deepEqual(await open("ko"), snapshot());
    assert.equal(queued.length, 0);
  });

  it("starts nothing while the analysis is being rerun, or for a reader with no AI consent", async () => {
    refreshing = true;
    assert.equal((await open("en")).translation, undefined);
    refreshing = false;
    stub(ConsentSvc, "mayRunAi", async () => false);
    assert.equal((await open("en")).translation, undefined);
    assert.equal(queued.length, 0);
  });

  it("keeps a line whose translation lost a figure as it was written, and doesn't ask for it again", async () => {
    ENGLISH["2025년 3월 1일 임차인이 입주했습니다."] = "The tenant moved in.";
    try {
      await open("en");
      await run();
      const shown = await open("en");
      assert.equal(shown.reconstruction.narrative, "2025년 3월 1일 임차인이 입주했습니다.");
      assert.equal(shown.translation, undefined);
    } finally {
      ENGLISH["2025년 3월 1일 임차인이 입주했습니다."] = "The tenant moved in on March 1, 2025.";
    }
  });
});
