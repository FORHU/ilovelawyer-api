/** Law & Precedent on UK dev, Dec 30: a run read 4 suggestions, the next "no usable reply", so
 * the pane stayed empty. One more ask, a wrapper object read as its list, and a log line that
 * says why, with no case text. No live services: everything is patched on its CommonJS module. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import CaseAuthorityAiSvc from "../src/services/case-authority-ai.service";
import { addCaseSuggestions, describeAuthorityReply, extractAuthoritySuggestions, MAX_AUTHORITIES_PER_GROUND } from "../src/utils/case-authority-parse";
import { buildAuthoritySuggestionPrompt } from "../src/services/case-authority-ai.service";
import CaseAccess from "../src/utils/case-access";
import CaseFindingRepo from "../src/repositories/case-finding.repository";
import CaseAuthorityRepo from "../src/repositories/case-authority.repository";
import CaseRepo from "../src/repositories/case.repository";
import DocumentRepo from "../src/repositories/document.repository";
import * as chatWonder from "../src/utils/chatWonder";
import * as excerpts from "../src/utils/case-document-excerpts";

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

const statute = `{"ground": 1, "kind": "STATUTE", "citation": "Housing Act 2004, s 213", "title": "Housing Act 2004", "stance": "STATUTE"}`;
const aCase = `{"ground": 1, "kind": "CASE", "citation": "[2013] EWCA Civ 669", "title": "Superstrike Ltd v Rodrigues", "stance": "ON_POINT"}`;
const good = `[AUTHORITIES]\n[${statute}, ${aCase}]\n[/AUTHORITIES]`;
const statutesOnly = `[AUTHORITIES]\n[${statute}]\n[/AUTHORITIES]`;

describe("Law & Precedent reply reading", () => {
  it("reads a list wrapped in an object", () => {
    const reply = '[AUTHORITIES]\n{"authorities": [{"ground": 1, "kind": "CASE", "citation": "[2013] EWCA Civ 669"}]}\n[/AUTHORITIES]';
    expect(extractAuthoritySuggestions(reply, 1)?.map((s) => s.citation)).to.deep.equal(["[2013] EWCA Civ 669"]);
  });

  it("reads the list when the tags are left off", () => {
    const reply = 'Here they are: [{"ground": 1, "kind": "STATUTE", "citation": "Housing Act 2004, s 213"}]';
    expect(extractAuthoritySuggestions(reply, 1)?.map((s) => s.citation)).to.deep.equal(["Housing Act 2004, s 213"]);
    expect(extractAuthoritySuggestions("See [Smith v Jones] for more.", 1)).to.equal(null);
  });

  it("describes an unreadable reply without its text", () => {
    expect(describeAuthorityReply("The deposit for Sam Taylor was not protected.")).to.deep.equal({ replyChars: 45, blockFound: false, hasUrl: false });
    const d = describeAuthorityReply('[AUTHORITIES]\n[{"ground": 1, "citation": "Sam Taylor" "kind": "CASE"}]\n[/AUTHORITIES]');
    expect(d).to.include({ blockFound: true, startsWith: "[" });
    expect(JSON.stringify(d)).to.not.include("Sam Taylor");
  });
});

describe("Law & Precedent case law", () => {
  const row = (groundIndex: number, kind: "STATUTE" | "CASE", citation: string) =>
    ({ groundIndex, kind, stance: kind === "CASE" ? "ON_POINT" : "STATUTE", citation, title: null, rationale: null }) as const;

  it("adds only cases, within the per-ground limit and without repeats", () => {
    const first = [row(0, "STATUTE", "Housing Act 2004, s 213"), row(1, "STATUTE", "Housing Act 2004, s 214"), row(1, "STATUTE", "Housing Act 1988, s 21")];
    const more = [row(0, "CASE", "[2013] EWCA Civ 669"), row(0, "CASE", "[2013] EWCA Civ 669"), row(0, "STATUTE", "Deregulation Act 2015, s 30"), row(1, "CASE", "[2014] EWCA Civ 1604")];
    const out = addCaseSuggestions(first, more);
    expect(MAX_AUTHORITIES_PER_GROUND).to.equal(2);
    expect(out.map((s) => s.citation)).to.deep.equal([
      "Housing Act 2004, s 213", "Housing Act 2004, s 214", "Housing Act 1988, s 21", "[2013] EWCA Civ 669",
    ]);
  });

  it("asks for the leading case and a bare citation in the prompt", () => {
    const uk = buildAuthoritySuggestionPrompt([{ label: "Was the deposit protected?", detail: null }], "UK", "ENGLAND_AND_WALES");
    expect(uk).to.include("leading reported case").and.include("case_law_search").and.include("no case name in front").and.include('"[2022] UKSC 34"');
    expect(buildAuthoritySuggestionPrompt([{ label: "Was the contract breached?", detail: null }], "PH")).to.include('"G.R. No. 123456"');
  });
});

describe("CaseAuthorityAiSvc.suggestForGrounds asks again once", () => {
  let replies: string[];
  let asked: number;
  let saved: unknown[] | undefined;
  let prompts: string[];

  beforeEach(() => {
    asked = 0;
    prompts = [];
    saved = undefined;
    patch([
      [CaseAccess, "resolveTenantCode", async () => "UK"],
      [CaseAccess, "resolveUkJurisdiction", async () => "ENGLAND_AND_WALES"],
      [CaseFindingRepo, "list", async () => [{ id: "g1", label: "Was the deposit protected?", detail: null }]],
      [DocumentRepo, "listAllByCase", async () => []],
      [excerpts, "buildFactExcerptPack", async () => ({ text: "", chunkIds: [], factCount: 0 })],
      [chatWonder, "getChatWonderSessionId", async () => "sess-1"],
      [chatWonder, "streamChatWonderMessage", async (_s: string, text: string) => (prompts.push(text), { content: replies[asked++] ?? "" })],
      [CaseAuthorityAiSvc, "verify", async (s: unknown[]) => s],
      [CaseAuthorityRepo, "replaceAiAuthorities", async (_c: string, rows: unknown[]) => void (saved = rows)],
      [CaseRepo, "setLawPrecedentInputKey", async () => undefined],
      [CaseRepo, "getLawPrecedentInputKey", async () => null],
    ]);
  });

  it("saves the second reply when the first has no readable list", async () => {
    replies = ["I could not find any authorities.", good];
    expect(await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true })).to.equal("saved");
    expect(asked).to.equal(2);
    expect(saved).to.have.length(2);
    expect(prompts[0]).to.include("read by software").and.not.include("## REMINDER");
    expect(prompts[1]).to.include("## REMINDER");
  });

  it("gives up after one more ask, saving nothing", async () => {
    replies = ["no block", "still no block"];
    expect(await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true })).to.equal("noUsableReply");
    expect(asked).to.equal(2);
    expect(saved).to.equal(undefined);
  });

  it("asks once when the first reply reads and has a case", async () => {
    replies = [good];
    await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true });
    expect(asked).to.equal(1);
  });

  it("asks once more for cases when the list has statutes only, and adds them", async () => {
    replies = [statutesOnly, `[AUTHORITIES]\n[${aCase}, ${statute}]\n[/AUTHORITIES]`];
    expect(await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true })).to.equal("saved");
    expect(asked).to.equal(2);
    expect(prompts[0]).to.not.include("## CASES");
    expect(prompts[1]).to.include("## CASES");
    expect((saved as { kind: string; citation: string }[]).map((s) => `${s.kind} ${s.citation}`)).to.deep.equal([
      "STATUTE Housing Act 2004, s 213",
      "CASE [2013] EWCA Civ 669",
    ]);
  });

  it("keeps the statutes when the cases ask finds none or can't be read", async () => {
    replies = [statutesOnly, "[AUTHORITIES]\n[]\n[/AUTHORITIES]"];
    await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true });
    expect(saved).to.have.length(1);
    asked = 0;
    replies = [statutesOnly, "no block"];
    expect(await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true })).to.equal("saved");
    expect(saved).to.have.length(1);
  });
});
