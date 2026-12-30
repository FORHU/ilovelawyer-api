/** A findings reply whose block can't be read must not empty the panel: Legal Issues on UK dev
 * (Dec 30) came back as 2,462 characters, 0 findings, and the pane was replaced with nothing.
 * No Postgres or Chat Wonder: repositories, services and utils are patched on their CommonJS
 * module objects, as in analysis-refresh-downstream-panes.spec.ts. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import CaseFindingAiSvc from "../src/services/case-finding-ai.service";
import CaseFindingRepo from "../src/repositories/case-finding.repository";
import CaseRepo from "../src/repositories/case.repository";
import DocumentRepo from "../src/repositories/document.repository";
import CaseAccess from "../src/utils/case-access";
import FindingJevSvc from "../src/services/finding-jev.service";
import CaseAuthorityAiSvc from "../src/services/case-authority-ai.service";
import * as chatWonder from "../src/utils/chatWonder";
import * as excerpts from "../src/utils/case-document-excerpts";
import * as refreshWrite from "../src/services/case-refresh-write";
import { readCaseFindings } from "../src/utils/case-finding-parse";

type Patch = [object, string, unknown];
const restores: Patch[] = [];
function patch(patches: Patch[]) {
  for (const [target, key, value] of patches) {
    restores.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  }
}
afterEach(() => {
  while (restores.length) {
    const [target, key, value] = restores.pop()!;
    (target as any)[key] = value;
  }
});

const blocks = (legal: string, weaknesses = "[]") =>
  `[LEGAL_ISSUES]\n${legal}\n[/LEGAL_ISSUES]\n[WEAKNESSES]\n${weaknesses}\n[/WEAKNESSES]\n[STRENGTHS]\n[]\n[/STRENGTHS]\n[ATTACK_STRATEGY]\n[]\n[/ATTACK_STRATEGY]\n[DEFENSE_STRATEGY]\n[]\n[/DEFENSE_STRATEGY]`;

describe("readCaseFindings: an unreadable block is not an empty one", () => {
  it("reports no problem for an empty array, the model finding nothing", () => {
    expect(readCaseFindings(blocks("[]")).problems).to.deep.equal([]);
  });

  it("reports rows without a usable label, with their field names and no values", () => {
    const { findings, problems } = readCaseFindings(blocks(JSON.stringify([{ issue: "Was the deposit protected?", status: "OPEN" }])));
    expect(findings).to.deep.equal([]);
    expect(problems).to.deep.equal([{ category: "LEGAL_ISSUE", reason: "no_usable_items", chars: 56, rows: 1, keys: ["issue", "status"] }]);
  });

  it("reports a body that isn't a JSON array, and a block left out of the reply", () => {
    const { problems } = readCaseFindings(blocks("The key issue is whether the deposit was protected."));
    expect(problems.map((p) => [p.category, p.reason])).to.deep.equal([["LEGAL_ISSUE", "not_json"]]);
    const missing = readCaseFindings("[WEAKNESSES]\n[]\n[/WEAKNESSES]").problems.map((p) => [p.category, p.reason]);
    expect(missing).to.deep.include(["LEGAL_ISSUE", "missing"]);
  });
});

describe("CaseFindingAiSvc keeps a panel when its block can't be read", () => {
  let replaced: { category: string | undefined; count: number }[];
  let formatStamped: boolean;

  function reply(content: string) {
    patch([[chatWonder, "streamChatWonderMessage", async () => ({ content })]]);
  }

  beforeEach(() => {
    replaced = [];
    formatStamped = false;
    patch([
      [CaseAccess, "resolveTenantCode", async () => "UK"],
      [CaseAccess, "resolveUkJurisdiction", async () => "ENGLAND_AND_WALES"],
      [CaseAccess, "resolveClientSide", async () => null],
      [DocumentRepo, "listAllByCase", async () => [{ id: "d-1", name: "Tenancy agreement.pdf", ragStatus: "READY" }]],
      [excerpts, "buildFactExcerptPack", async () => ({ text: "excerpt", chunkIds: ["c-1"], factCount: 1 })],
      [chatWonder, "getChatWonderSessionId", async () => "sess-1"],
      [FindingJevSvc, "verifyParsed", async (_c: string, parsed: unknown[]) => parsed],
      [refreshWrite, "assertCaseRefreshCurrent", async () => undefined],
      [CaseFindingRepo, "replaceAiFindings", async (_c: string, rows: unknown[], category?: string) => void replaced.push({ category, count: rows.length })],
      [CaseFindingRepo, "list", async () => []],
      [CaseRepo, "setFindingsFormatVersion", async () => void (formatStamped = true)],
      [CaseAuthorityAiSvc, "suggestForGrounds", async () => undefined],
    ]);
  });

  const run = (only?: string) => (CaseFindingAiSvc as any).generateFromDocumentsInner("case-1", only);

  it("fails the Legal Issues Regenerate instead of emptying the pane", async () => {
    reply(blocks(JSON.stringify([{ issue: "Was the deposit protected?" }])));
    let status: number | undefined;
    await run("LEGAL_ISSUE").catch((err: { statusCode?: number }) => (status = err.statusCode));
    expect(status).to.equal(502);
    expect(replaced).to.deep.equal([]);
  });

  it("still empties Legal Issues when the model says there are none", async () => {
    reply(blocks("[]"));
    await run("LEGAL_ISSUE");
    expect(replaced).to.deep.equal([{ category: "LEGAL_ISSUE", count: 0 }]);
  });

  it("on a full run keeps the unreadable category and replaces the others, leaving the case to retry", async () => {
    reply(blocks("not json", JSON.stringify([{ label: "No inventory signed", status: "MATERIAL" }])));
    await run();
    expect(replaced.map((r) => r.category)).to.not.include("LEGAL_ISSUE");
    expect(replaced).to.deep.include({ category: "WEAKNESS", count: 1 });
    expect(formatStamped).to.equal(false);
  });
});
