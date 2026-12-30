/** Law & Precedent on UK dev, Dec 30: a run read 4 suggestions, the next "no usable reply", so
 * the pane stayed empty. One more ask, a wrapper object read as its list, and a log line that
 * says why, with no case text. No live services: everything is patched on its CommonJS module. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import CaseAuthorityAiSvc from "../src/services/case-authority-ai.service";
import { describeAuthorityReply, extractAuthoritySuggestions } from "../src/utils/case-authority-parse";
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

const good = `[AUTHORITIES]\n[{"ground": 1, "kind": "STATUTE", "citation": "Housing Act 2004, s 213", "title": "Housing Act 2004", "stance": "STATUTE"}]\n[/AUTHORITIES]`;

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
    expect(saved).to.have.length(1);
    expect(prompts[0]).to.include("read by software").and.not.include("## REMINDER");
    expect(prompts[1]).to.include("## REMINDER");
  });

  it("gives up after one more ask, saving nothing", async () => {
    replies = ["no block", "still no block"];
    expect(await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true })).to.equal("noUsableReply");
    expect(asked).to.equal(2);
    expect(saved).to.equal(undefined);
  });

  it("asks once when the first reply reads", async () => {
    replies = [good];
    await CaseAuthorityAiSvc.suggestForGrounds("case-1", { force: true });
    expect(asked).to.equal(1);
  });
});
