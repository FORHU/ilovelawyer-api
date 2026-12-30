/** Reading a case chat message for a Terminal edit: the extractor's
 * reply is parsed strictly, its fields are typed from the pane's own schema, and a candidate only
 * becomes a proposal when it names a live item and a value the pane would accept. No Postgres —
 * the catalog, Jev and chat-wonder are stubbed where a test needs them. */
import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import ChatTerminalEditSvc, { coerceEditValue, type CatalogItems } from "../src/services/chat-terminal-edit.service";
import {
  NEVER_CHAT_EDITABLE_PANES,
  TERMINAL_EDIT_ADAPTERS,
  adapterActions,
  editFields,
  sameEditValue,
  terminalEditAdapter,
  toEditValue,
} from "../src/services/terminal-edit-adapters";
import { looksLikeEditRequest, parseTerminalEditReply, terminalEditInstruction, type TerminalEditReply } from "../src/utils/terminal-edit-intent";
import * as typesafe from "../src/utils/typesafeClient";
import * as chatWonder from "../src/utils/chatWonder";
import CaseRepo from "../src/repositories/case.repository";

const restore: (() => void)[] = [];
function stub(target: object, key: string, value: unknown) {
  const fields = target as Record<string, unknown>;
  const original = fields[key];
  fields[key] = value;
  restore.push(() => {
    fields[key] = original;
  });
}
afterEach(() => {
  while (restore.length) restore.pop()!();
});

const witness = terminalEditAdapter("witness")!;
const reyes = { id: "w-1", name: "M. Reyes", role: "Supervisor", status: "OUTSTANDING", statementDueOn: new Date("2026-03-02T00:00:00Z") };
const items = (): CatalogItems =>
  new Map([
    ["witness:1", { adapter: witness, row: reyes }],
    ["finding.WEAKNESS:1", { adapter: terminalEditAdapter("finding.WEAKNESS")!, row: { id: "f-1", label: "No written warning", tag: "MINOR", category: "WEAKNESS" } }],
  ]);
const edit = (target: string, action: "added" | "edited" | "removed", ref: string | null, values: Record<string, unknown> = {}) =>
  ({ kind: "edit", target, action, ref, values }) as TerminalEditReply;

describe("parseTerminalEditReply", () => {
  it("reads no edit, an unclear request and an edit", () => {
    expect(parseTerminalEditReply('{"edit":null}')).to.deep.equal({ kind: "none" });
    expect(parseTerminalEditReply('{"ambiguous":true}')).to.deep.equal({ kind: "ambiguous" });
    expect(parseTerminalEditReply('```json\n{"edit":{"target":"witness","action":"edited","ref":"witness:1","values":{"status":"ADVERSE"}}}\n```')).to.deep.equal({
      kind: "edit",
      target: "witness",
      action: "edited",
      ref: "witness:1",
      values: { status: "ADVERSE" },
    });
  });

  it("treats anything malformed as no edit", () => {
    expect(parseTerminalEditReply("I can't do that")).to.deep.equal({ kind: "none" });
    expect(parseTerminalEditReply('{"edit":{"target":"witness","action":"merged","ref":"witness:1"}}')).to.deep.equal({ kind: "none" });
    expect(parseTerminalEditReply('{"edit":{"target":"witness","action":"edited","ref":"witness:1","values":{"status":{"x":1}}}}')).to.deep.equal({ kind: "none" });
    expect(parseTerminalEditReply('{"edit":{"target":"witness","action":"edited","values":["ADVERSE"]}}')).to.deep.equal({ kind: "none" });
  });
});

describe("Terminal edit adapters", () => {
  it("never offer the AI Legal Assistant or AI Reasoning panes", () => {
    expect(TERMINAL_EDIT_ADAPTERS.map((a) => a.pane)).to.not.include.members([...NEVER_CHAT_EDITABLE_PANES]);
    expect(NEVER_CHAT_EDITABLE_PANES).to.have.members(["chat", "trace"]);
  });

  it("type each field from the pane's own schema", () => {
    const fields = editFields(witness, "update");
    expect(fields.find((f) => f.name === "status")).to.deep.include({ kind: "enum", options: ["READY", "ADVERSE", "OUTSTANDING"] });
    expect(fields.find((f) => f.name === "statementDueOn")).to.deep.include({ kind: "date", nullable: true });
    expect(fields.find((f) => f.name === "statementReceived")).to.deep.include({ kind: "boolean" });
    expect(fields.find((f) => f.name === "role")).to.deep.include({ kind: "text", nullable: false });
  });

  it("only offer a field the pane itself takes for that change", () => {
    const authority = terminalEditAdapter("authority")!;
    expect(editFields(authority, "create").map((f) => f.name)).to.include("kind");
    expect(editFields(authority, "update").map((f) => f.name)).to.not.include("kind");
  });

  it("narrow a finding's tags to the ones its category allows", () => {
    const tags = editFields(terminalEditAdapter("finding.WEAKNESS")!, "update").find((f) => f.name === "tag")!.options!;
    expect(tags).to.include("MATERIAL").and.not.include("READY");
  });

  it("compare stored values the way the card shows them", () => {
    expect(toEditValue(new Date("2026-03-02T00:00:00Z"))).to.equal("2026-03-02");
    expect(toEditValue(undefined)).to.equal(null);
    expect(sameEditValue(null, "")).to.equal(true);
    expect(sameEditValue("ADVERSE", "READY")).to.equal(false);
  });
});

describe("coerceEditValue", () => {
  const status = editFields(witness, "update").find((f) => f.name === "status")!;
  const due = editFields(witness, "update").find((f) => f.name === "statementDueOn")!;
  const amount = editFields(terminalEditAdapter("damage")!, "update").find((f) => f.name === "amount")!;
  const stance = editFields(terminalEditAdapter("authority")!, "update").find((f) => f.name === "stance")!;

  it("matches an option case-blind and returns the option itself", () => {
    expect(coerceEditValue(status, "adverse")).to.equal("ADVERSE");
    expect(coerceEditValue(stance, "on point")).to.equal("ON_POINT");
    expect(coerceEditValue(status, "hostile")).to.equal(undefined);
  });

  it("takes dates as YYYY-MM-DD and numbers with separators", () => {
    expect(coerceEditValue(due, "2026-04-01")).to.equal("2026-04-01");
    expect(coerceEditValue(due, "next Tuesday")).to.equal(undefined);
    expect(coerceEditValue(due, null)).to.equal(null);
    expect(coerceEditValue(amount, "1,250,000")).to.equal(1250000);
  });
});

describe("ChatTerminalEditSvc.toProposal", () => {
  it("proposes an edit with its from-values taken from the live item", () => {
    const proposal = ChatTerminalEditSvc.toProposal(edit("witness", "edited", "witness:1", { status: "Adverse", statementDueOn: "2026-04-01" }), items());
    expect(proposal).to.deep.include({ target: "witness", pane: "witnesses", kind: "witness", action: "edited", itemId: "w-1", label: "M. Reyes" });
    expect(proposal!.changes).to.deep.equal([
      { field: "status", from: "OUTSTANDING", to: "ADVERSE" },
      { field: "statementDueOn", from: "2026-03-02", to: "2026-04-01" },
    ]);
  });

  it("offers nothing for an edit that changes nothing", () => {
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "edited", "witness:1", { status: "OUTSTANDING" }), items())).to.equal(null);
  });

  it("offers nothing for an unknown field, ref or target, or a ref on another pane", () => {
    const list = items();
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "edited", "witness:1", { credibility: 90 }), list)).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "edited", "witness:9", { status: "READY" }), list)).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("chat", "edited", "witness:1", { status: "READY" }), list)).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "edited", "finding.WEAKNESS:1", { status: "READY" }), list)).to.equal(null);
  });

  it("refuses a tag the finding's category doesn't take", () => {
    expect(ChatTerminalEditSvc.toProposal(edit("finding.WEAKNESS", "edited", "finding.WEAKNESS:1", { tag: "READY" }), items())).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("finding.WEAKNESS", "edited", "finding.WEAKNESS:1", { tag: "material" }), items())!.changes).to.deep.equal([
      { field: "tag", from: "MINOR", to: "MATERIAL" },
    ]);
  });

  it("proposes an added item only with its name and what the pane requires", () => {
    const added = ChatTerminalEditSvc.toProposal(edit("witness", "added", null, { name: "J. Santos", role: "HR officer", status: "ready" }), items());
    expect(added).to.deep.include({ action: "added", itemId: null, label: "J. Santos" });
    expect(added!.changes).to.deep.equal([
      { field: "name", from: null, to: "J. Santos" },
      { field: "role", from: null, to: "HR officer" },
      { field: "status", from: null, to: "READY" },
    ]);
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "added", null, { role: "HR officer" }), items())).to.equal(null);
    // A risk needs a severity; without one there is nothing the pane would accept.
    expect(ChatTerminalEditSvc.toProposal(edit("risk", "added", null, { title: "Limitation period" }), items())).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("risk", "added", null, { title: "Limitation period", severity: "deadline" }), items())).to.not.equal(null);
  });

  it("proposes a removal by ref", () => {
    expect(ChatTerminalEditSvc.toProposal(edit("witness", "removed", "witness:1"), items())).to.deep.include({
      action: "removed",
      itemId: "w-1",
      label: "M. Reyes",
      changes: [],
    });
  });
});

describe("Terminal edit adapters for the other panes", () => {
  const theory = { id: "t-1", title: "Constructive dismissal", thesis: "Pay was cut", claims: [], assumptions: [], openQuestions: [] };
  const claim = { id: "c-1", theoryId: "t-1", statement: "Pay was cut in March", stance: "ASSERTS", theory: "Constructive dismissal" };
  const contradiction = { id: "x-1", factKey: "start date", leftValue: "March", rightValue: "April", status: "OPEN", resolutionNote: null };
  const more = (): CatalogItems =>
    new Map([
      ["theory:1", { adapter: terminalEditAdapter("theory")!, row: theory }],
      ["theoryClaim:1", { adapter: terminalEditAdapter("theoryClaim")!, row: claim }],
      ["contradiction:1", { adapter: terminalEditAdapter("contradiction")!, row: contradiction }],
      ["witness:1", { adapter: witness, row: reyes }],
    ]);

  it("cover every pane but chat, reasoning, Audio Overview and Red Team", () => {
    const panes = new Set(TERMINAL_EDIT_ADAPTERS.map((a) => a.pane));
    for (const pane of ["witnesses", "legalIssues", "strengths", "weaknesses", "attackStrategy", "defenseStrategy", "command", "evidence", "damages", "law", "procedure", "theories", "decisions", "caseReconstruction", "mindMap"]) {
      expect(panes.has(pane as never), pane).to.equal(true);
    }
    expect(panes.has("audioOverview" as never)).to.equal(false);
    expect(panes.has("redTeam" as never)).to.equal(false);
  });

  it("offer only the actions the pane itself has", () => {
    expect(adapterActions(terminalEditAdapter("contradiction")!)).to.deep.equal(["edited"]);
    expect(adapterActions(terminalEditAdapter("todo")!)).to.deep.equal(["added", "edited"]);
    expect(adapterActions(terminalEditAdapter("theoryClaim")!)).to.deep.equal(["added", "edited", "removed"]);
    expect(ChatTerminalEditSvc.toProposal(edit("contradiction", "removed", "contradiction:1"), more())).to.equal(null);
  });

  it("add a theory's claim to the theory the extractor names, and nowhere else", () => {
    const added = ChatTerminalEditSvc.toProposal(edit("theoryClaim", "added", "theory:1", { statement: "No warning was given", stance: "asserts" }), more());
    expect(added).to.deep.include({ action: "added", parentId: "t-1", parentLabel: "Constructive dismissal", label: "No warning was given" });
    expect(ChatTerminalEditSvc.toProposal(edit("theoryClaim", "added", null, { statement: "No warning was given", stance: "ASSERTS" }), more())).to.equal(null);
    expect(ChatTerminalEditSvc.toProposal(edit("theoryClaim", "added", "witness:1", { statement: "No warning was given", stance: "ASSERTS" }), more())).to.equal(null);
  });

  it("send the fields a pane's update always takes, from the item as it is", () => {
    const noted = ChatTerminalEditSvc.toProposal(edit("contradiction", "edited", "contradiction:1", { resolutionNote: "Payslips settle it" }), more());
    expect(noted).to.deep.include({ label: "start date: March vs April" });
    expect(noted!.changes).to.deep.equal([{ field: "resolutionNote", from: null, to: "Payslips settle it" }]);
  });
});

describe("ChatTerminalEditSvc.propose", () => {
  const jevSays = (probability: number, calls: string[]) =>
    stub(typesafe, "jevAsk", async (feature: string) => {
      calls.push(feature);
      return { answers: { edit: { noul: probability } } };
    });

  it("costs nothing for an empty message", async () => {
    const calls: string[] = [];
    jevSays(0.99, calls);
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "   " })).to.deep.equal({ kind: "none" });
    expect(calls).to.deep.equal([]);
  });

  it("tells the reply not to claim a change when no card is coming", () => {
    const context = ChatTerminalEditSvc.contextFor({ kind: "none" });
    expect(context).to.include("NO TERMINAL EDIT").and.include("Do not say that anything on the Terminal was added, updated, corrected or removed");
  });

  it("stops after Jev when the message isn't an edit request", async () => {
    const calls: string[] = [];
    jevSays(0.1, calls);
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(chatWonder, "callChatWonderRest", async () => {
      throw new Error("the extractor must not run");
    });
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "What does Reyes' testimony prove?" })).to.deep.equal({ kind: "none" });
    expect(calls).to.deep.equal(["terminal-edit-intent"]);
  });

  it("proposes the extractor's edit once it holds up against the live items", async () => {
    const calls: string[] = [];
    let prompt = "";
    jevSays(0.95, calls);
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(ChatTerminalEditSvc, "catalog", async () => ({ entries: [], items: items() }));
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    stub(chatWonder, "callChatWonderRest", async (p: string) => {
      prompt = p;
      return { response: '{"edit":{"target":"witness","action":"edited","ref":"witness:1","values":{"status":"ADVERSE"}}}' };
    });
    const outcome = await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "Mark M. Reyes as adverse" });
    expect(outcome.kind).to.equal("proposed");
    expect(prompt).to.include("[terminal edit]").and.include("Mark M. Reyes as adverse");
    const context = ChatTerminalEditSvc.contextFor(outcome);
    expect(context).to.include('Witnesses: change the witness "M. Reyes" (status: OUTSTANDING (Incomplete) → ADVERSE)').and.include("Nothing has changed yet");
  });

  it("asks a clarifying question when the extractor can't pin the edit down or names something that isn't there", async () => {
    jevSays(0.95, []);
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(ChatTerminalEditSvc, "catalog", async () => ({ entries: [], items: items() }));
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    let reply = '{"ambiguous":true}';
    stub(chatWonder, "callChatWonderRest", async () => ({ response: reply }));
    const unclear = await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "fix the weakness" });
    expect(unclear).to.deep.equal({ kind: "ambiguous" });
    expect(ChatTerminalEditSvc.contextFor(unclear)).to.include("Ask one short question").and.include("Do not claim");
    reply = '{"edit":{"target":"witness","action":"edited","ref":"witness:7","values":{"status":"READY"}}}';
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "mark Cruz ready" })).to.deep.equal({ kind: "ambiguous" });
  });

  it("never proposes on a client's workspace case, and swallows failures", async () => {
    const calls: string[] = [];
    jevSays(0.95, calls);
    stub(CaseRepo, "isClientWorkspaceCase", async () => true);
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "Mark Reyes adverse" })).to.deep.equal({ kind: "none" });
    expect(calls).to.deep.equal([]);
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(ChatTerminalEditSvc, "catalog", async () => {
      throw new Error("db down");
    });
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "Mark Reyes adverse" })).to.deep.equal({ kind: "none" });
  });
});

describe("Case Summary key issues", () => {
  const risk = terminalEditAdapter("risk")!;
  const limitation = { id: "r-1", title: "Limitation period", severity: "MAJOR", status: "OPEN", confidence: null, description: null };
  const keyIssues = (): CatalogItems => new Map([["risk:1", { adapter: risk, row: limitation }]]);

  it("names the lawyer's risks as the Case Summary key issues, with each severity's priority", () => {
    expect(risk.paneTitle).to.equal("Key issues (Case Summary)");
    const severity = editFields(risk, "update").find((f) => f.name === "severity")!;
    expect(severity.shownAs).to.deep.include({ MAJOR: "High priority", UNVERIFIED: "Medium priority", MISSING_EVIDENCE: "Low priority" });
    // The finding panes whose open items are also key issues say so, with how a tag shows there.
    expect(terminalEditAdapter("finding.LEGAL_ISSUE")!.paneTitle).to.include("key issues on the Case Summary");
    const tag = editFields(terminalEditAdapter("finding.WEAKNESS")!, "update").find((f) => f.name === "tag")!;
    expect(tag.shownAs).to.deep.equal({
      MATERIAL: "Material (a High priority key issue on the Case Summary)",
      MINOR: "Open (a Medium priority key issue on the Case Summary)",
      CLOSED: "Closed (no longer a key issue)",
    });
    expect(editFields(terminalEditAdapter("finding.STRENGTH")!, "update").find((f) => f.name === "tag")!.shownAs).to.equal(undefined);
  });

  it("proposes moving a key issue from High to Medium, given the option or its shown form", () => {
    for (const said of ["UNVERIFIED", "Medium priority"]) {
      const proposal = ChatTerminalEditSvc.toProposal(edit("risk", "edited", "risk:1", { severity: said }), keyIssues());
      expect(proposal, said).to.deep.include({ target: "risk", pane: "command", action: "edited", itemId: "r-1", label: "Limitation period" });
      expect(proposal!.changes).to.deep.equal([{ field: "severity", from: "MAJOR", to: "UNVERIFIED" }]);
    }
    const proposal = ChatTerminalEditSvc.toProposal(edit("risk", "edited", "risk:1", { severity: "UNVERIFIED" }), keyIssues())!;
    expect(ChatTerminalEditSvc.describe(proposal)).to.equal(
      'Key issues (Case Summary): change the key issue (risk) "Limitation period" (severity: MAJOR (High priority) → UNVERIFIED (Medium priority))',
    );
    expect(ChatTerminalEditSvc.toProposal(edit("risk", "edited", "risk:1", { severity: "urgent" }), keyIssues())).to.equal(null);
  });

  it("shows the extractor each key issue's priority and how to read it", async () => {
    for (const adapter of TERMINAL_EDIT_ADAPTERS) stub(adapter, "list", async () => (adapter.key === "risk" ? [limitation] : []));
    stub(ChatTerminalEditSvc, "documentNames", async () => new Map());
    const { entries } = await ChatTerminalEditSvc.catalog("c-1", "make the limitation issue medium priority");
    const entry = entries.find((e) => e.target === "risk")!;
    expect(entry.pane).to.equal("Key issues (Case Summary)");
    expect(entry.fields.find((f) => f.name === "severity")!.shownAs).to.deep.include({ MAJOR: "High priority" });
    expect(entry.items[0]).to.deep.include({ ref: "risk:1" });
    expect(terminalEditInstruction()).to.include('Where a field has "shownAs"');
  });

  it("reads the other panes' words the way the panes show them", () => {
    const status = editFields(witness, "update").find((f) => f.name === "status")!;
    expect(status.shownAs).to.deep.equal({ OUTSTANDING: "Incomplete" });
    expect(coerceEditValue(status, "incomplete")).to.equal("OUTSTANDING");
    const gap = editFields(terminalEditAdapter("missingEvidence")!, "update").find((f) => f.name === "status")!;
    expect(coerceEditValue(gap, "Obtained")).to.equal("RESOLVED");
    const weakness = editFields(terminalEditAdapter("finding.WEAKNESS")!, "update").find((f) => f.name === "tag")!;
    expect(coerceEditValue(weakness, "Open (a Medium priority key issue on the Case Summary)")).to.equal("MINOR");
    expect(coerceEditValue(weakness, "open")).to.equal("MINOR");
    const severity = editFields(terminalEditAdapter("risk")!, "update").find((f) => f.name === "severity")!;
    expect(coerceEditValue(severity, "High priority")).to.equal("MAJOR");
  });

  it("reads a priority change as an edit request", () => {
    for (const yes of ["set the limitation issue to medium", "make the costs issue low priority", "lower the priority of the costs issue"])
      expect(looksLikeEditRequest(yes), yes).to.equal(true);
    expect(looksLikeEditRequest("Which key issue has the highest priority?")).to.equal(false);
  });
});
