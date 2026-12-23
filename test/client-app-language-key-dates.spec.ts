/** ilovelawyer-api#920: a KR client case read in English gets English key-date titles on its timeline.
 * The client routes keep the app language on the case (Case.clientAppLanguage), the background case
 * strategy run reads it (krCaseAnalysisLanguage), and a reply whose titles are in the wrong language
 * is asked for once more. No database: repositories and services are monkeypatched on their module
 * objects, as in test/analysis-refresh-downstream-panes.spec.ts.
 */
import { expect } from "chai";
import { describe, it, afterEach, beforeEach } from "mocha";
import type { Request } from "express";
import CaseRepo from "../src/repositories/case.repository";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import DocumentRepo from "../src/repositories/document.repository";
import ProceduralDeadlineRepo from "../src/repositories/procedural-deadline.repository";
import OrganizationRepo from "../src/repositories/organization.repository";
import CaseAccess from "../src/utils/case-access";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import CaseTimelineSvc from "../src/services/case-timeline.service";
import CaseStrategySvc from "../src/services/case-strategy.service";
import * as chatWonder from "../src/utils/chatWonder";
import * as excerpts from "../src/utils/case-document-excerpts";
import { withAppLanguage } from "../src/context/app-language";
import { krCaseAnalysisLanguage } from "../src/utils/case-analysis-language";
import { keyDateTitleFits, pickKeyDates, wrongLanguageKeyDates, type ParsedKeyDate } from "../src/utils/case-strategy-parse";
import recordCaseAppLanguage, { forgetRecordedAppLanguages } from "../src/middleware/record-case-app-language.middleware";
import clientRoute from "../src/routes/client.route";

const saved: [object, string, unknown][] = [];
function patch(entries: [object, string, unknown][]) {
  for (const [target, key, value] of entries) {
    saved.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  }
}
function restoreAll() {
  while (saved.length) {
    const [target, key, value] = saved.pop()!;
    (target as any)[key] = value;
  }
}

/** Runs `fn` inside a client request that sent X-App-Language: `language`. */
function inAppLanguage<T>(language: string, fn: () => Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    withAppLanguage({ headers: { "x-app-language": language } } as never, {} as never, () => {
      fn().then(resolve, reject);
    });
  });
}

const date = (title: string): ParsedKeyDate => ({ title, date: "2024-10-18", documentId: "D1", pageNumber: 1 });

describe("KR client case language (ilovelawyer-api#920)", () => {
  afterEach(restoreAll);

  describe("krCaseAnalysisLanguage", () => {
    const stubCase = (row: { language: string; clientAppLanguage: string | null } | null) =>
      patch([[CaseRepo, "findLanguage", async () => row]]);

    it("uses the app language the client last had on the case over the case's own language", async () => {
      stubCase({ language: "ko", clientAppLanguage: "en" });
      expect(await krCaseAnalysisLanguage("c1", "KR")).to.equal("en");
      stubCase({ language: "en", clientAppLanguage: "ko" });
      expect(await krCaseAnalysisLanguage("c1", "KR")).to.equal("ko");
    });

    it("keeps the case's own language when no app language was kept (lawyer cases, older client cases)", async () => {
      stubCase({ language: "ko", clientAppLanguage: null });
      expect(await krCaseAnalysisLanguage("c1", "KR")).to.equal("ko");
      stubCase({ language: "en", clientAppLanguage: null });
      expect(await krCaseAnalysisLanguage("c1", "KR")).to.equal("en");
      stubCase(null);
      expect(await krCaseAnalysisLanguage("c1", "KR")).to.equal("ko");
    });

    it("takes the language of the request being served first", async () => {
      stubCase({ language: "ko", clientAppLanguage: "ko" });
      expect(await inAppLanguage("en", () => krCaseAnalysisLanguage("c1", "KR"))).to.equal("en");
    });

    it("leaves other tenants undecided", async () => {
      stubCase({ language: "ko", clientAppLanguage: "en" });
      expect(await krCaseAnalysisLanguage("c1", "UK")).to.equal(undefined);
      expect(await inAppLanguage("en", () => krCaseAnalysisLanguage("c1", "PH"))).to.equal(undefined);
    });
  });

  describe("recordCaseAppLanguage", () => {
    let writes: [string, string, string][];
    beforeEach(() => {
      writes = [];
      forgetRecordedAppLanguages();
      patch([[ClientCaseRepo, "recordAppLanguage", async (id: string, org: string, language: string) => void writes.push([id, org, language])]]);
    });

    const request = (method: string, language?: string, organizationId = "org-1") =>
      ({ method, headers: language ? { "x-app-language": language } : {}, workspace: { organizationId, role: "OWNER", tenantCode: "KR" } }) as unknown as Request;
    const run = (req: Request, caseId = "case-1") =>
      new Promise<void>((resolve) => void recordCaseAppLanguage(req, {} as never, () => resolve(), caseId));

    it("keeps the app language of a change on the case, in the client's own workspace", async () => {
      await run(request("POST", "en-US"));
      expect(writes).to.deep.equal([["case-1", "org-1", "en"]]);
    });

    it("writes again only when the language changes", async () => {
      await run(request("POST", "en"));
      await run(request("PATCH", "en"));
      await run(request("POST", "ko"));
      expect(writes.map((w) => w[2])).to.deep.equal(["en", "ko"]);
    });

    it("doesn't let another workspace's call stand in for the owner's", async () => {
      await run(request("POST", "en", "org-other"));
      await run(request("POST", "en", "org-1"));
      expect(writes.map((w) => w[1])).to.deep.equal(["org-other", "org-1"]);
    });

    it("skips reads and calls with no app language", async () => {
      await run(request("GET", "en"));
      await run(request("HEAD", "en"));
      await run(request("POST"));
      await run(request("POST", "fr"));
      expect(writes).to.deep.equal([]);
    });

    it("never fails the request when the write fails", async () => {
      patch([[ClientCaseRepo, "recordAppLanguage", async () => { throw new Error("db down"); }]]);
      await run(request("POST", "en"));
    });

    it("is wired on the client router for every :caseId route", () => {
      const params = (clientRoute as any).params as Record<string, unknown[]>;
      expect(params.caseId).to.have.length(1);
    });
  });

  describe("key date titles", () => {
    it("counts an English title with a Korean name or quoted term as English", () => {
      expect(keyDateTitleFits("Lease contract signing date", "en")).to.equal(true);
      expect(keyDateTitleFits("Certified letter sent to 김철수", "en")).to.equal(true);
      expect(keyDateTitleFits("Mortgage registration (근저당권 설정)", "en")).to.equal(true);
    });

    it("counts a Korean title as not English, and an English one as not Korean", () => {
      expect(keyDateTitleFits("임대차계약 체결일", "en")).to.equal(false);
      expect(keyDateTitleFits("근저당권 설정 등기 완료 (Mortgage)", "en")).to.equal(false);
      expect(keyDateTitleFits("임대차계약 체결일", "ko")).to.equal(true);
      expect(keyDateTitleFits("Lease signed", "ko")).to.equal(false);
    });

    it("accepts anything when no language was asked for", () => {
      expect(keyDateTitleFits("임대차계약 체결일", undefined)).to.equal(true);
      expect(wrongLanguageKeyDates([date("임대차계약 체결일")], undefined)).to.equal(0);
    });

    it("keeps the reply with fewer wrong-language titles, the first on a tie", () => {
      const korean = [date("임대차계약 체결일"), date("임대차기간 시작일")];
      const english = [date("Lease signed"), date("Lease starts")];
      expect(pickKeyDates(korean, english, "en")).to.equal(english);
      expect(pickKeyDates(english, korean, "en")).to.equal(english);
      expect(pickKeyDates(korean, [...korean], "en")).to.equal(korean);
      expect(pickKeyDates(undefined, korean, "en")).to.equal(korean);
      expect(pickKeyDates(korean, undefined, "en")).to.equal(korean);
    });
  });

  describe("CaseStrategySvc on a KR client case read in English", () => {
    const reply = (titles: string[]) => `[STRATEGY]
[{"label": "Ask for the deposit back in writing", "sourceLabel": "lease.pdf"}]
[/STRATEGY]
[TODOS]
[]
[/TODOS]
[DATES]
${JSON.stringify(titles.map((title, i) => ({ title, date: `2024-10-1${i}`, documentId: "D1", pageNumber: 1 })))}
[/DATES]`;

    let calls: { prompt: string; replyLanguage: unknown }[];
    let savedDates: ParsedKeyDate[] | undefined;
    let replies: string[];

    beforeEach(() => {
      calls = [];
      savedDates = undefined;
      patch([
        [AiGenerationLockSvc, "run", async (_c: string, _k: string, fn: () => Promise<unknown>) => fn()],
        [CaseAccess, "resolveTenantCode", async () => "KR"],
        [DocumentRepo, "listAllByCase", async () => [{ id: "doc-1", name: "lease.pdf", ragStatus: "READY" }]],
        [excerpts, "buildFactExcerptPack", async () => ({ text: "[D1 p.1] 임대차계약서", chunkIds: [], factCount: 0 })],
        [CaseRepo, "findLanguage", async () => ({ language: "ko", clientAppLanguage: "en" })],
        [chatWonder, "getChatWonderSessionId", async () => "sess-1"],
        [chatWonder, "streamChatWonderMessage", async (...args: unknown[]) => {
          calls.push({ prompt: args[1] as string, replyLanguage: args[9] });
          return { content: replies.shift() ?? "" };
        }],
        [ProceduralDeadlineRepo, "replaceAiProcedureItems", async () => undefined],
        [ProceduralDeadlineRepo, "listProcedureItems", async () => []],
        [CaseTimelineSvc, "replaceDocumentDates", async (_c: string, _ids: string[], dates: ParsedKeyDate[]) => { savedDates = dates; return []; }],
        [OrganizationRepo, "writeAudit", async () => undefined],
      ]);
    });

    it("asks for English and saves the English titles it gets", async () => {
      replies = [reply(["Lease contract signing date", "Lease start date"])];
      await CaseStrategySvc.generateFromDocuments("case-1");
      expect(calls).to.have.length(1);
      expect(calls[0]!.replyLanguage).to.equal("en");
      expect(calls[0]!.prompt).to.contain("Write generated prose in English");
      expect(savedDates!.map((d) => d.title)).to.deep.equal(["Lease contract signing date", "Lease start date"]);
    });

    it("asks once more when the titles come back in Korean, and saves the English ones", async () => {
      replies = [reply(["임대차계약 체결일", "임대차기간 시작일"]), reply(["Lease contract signing date", "Lease start date"])];
      await CaseStrategySvc.generateFromDocuments("case-1");
      expect(calls).to.have.length(2);
      expect(savedDates!.map((d) => d.title)).to.deep.equal(["Lease contract signing date", "Lease start date"]);
    });

    it("keeps the dates when the retry is no better, rather than losing them", async () => {
      replies = [reply(["임대차계약 체결일"]), reply(["임대차계약 체결일"])];
      await CaseStrategySvc.generateFromDocuments("case-1");
      expect(calls).to.have.length(2);
      expect(savedDates!.map((d) => d.title)).to.deep.equal(["임대차계약 체결일"]);
    });

    it("leaves a KR case read in Korean as it was: Korean asked for, no retry", async () => {
      patch([[CaseRepo, "findLanguage", async () => ({ language: "ko", clientAppLanguage: "ko" })]]);
      replies = [reply(["임대차계약 체결일"])];
      await CaseStrategySvc.generateFromDocuments("case-1");
      expect(calls).to.have.length(1);
      expect(calls[0]!.replyLanguage).to.equal("ko");
      expect(savedDates!.map((d) => d.title)).to.deep.equal(["임대차계약 체결일"]);
    });
  });
});
