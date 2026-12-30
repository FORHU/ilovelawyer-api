/** Which pane items the extractor is shown for a message, and reading a correction end to end with
 * Jev and chat-wonder stubbed. The Romano v Garo case: "the last payment of £500,000 was made on
 * May 30 not May 3" has to reach the timeline's "Fourth payment of £500,000" even when the
 * timeline holds more events than one pane may list. No Postgres. */
import { expect } from "chai";
import { afterEach, describe, it } from "mocha";
import ChatTerminalEditSvc from "../src/services/chat-terminal-edit.service";
import { TERMINAL_EDIT_ADAPTERS, terminalEditAdapter } from "../src/services/terminal-edit-adapters";
import {
  EDIT_CATALOG_MAX_ITEMS,
  EDIT_CATALOG_MAX_TOTAL_ITEMS,
  looksLikeEditRequest,
  messageTerms,
  rankCatalogRows,
  rowHaystack,
  terminalEditInstruction,
  type EditCatalogEntry,
} from "../src/utils/terminal-edit-intent";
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
  delete process.env.USE_CHAT_TERMINAL_EDITS;
  delete process.env.CHAT_TERMINAL_EDIT_TIMEOUT_MS;
});

const USER_MESSAGE =
  "there is a correction I want to do on Daniel Romano's Witness Statement: the last payment of £500,000. was made on May 30 not May 3.";

/** A busy timeline, in stored (date) order: 60 events before the fourth payment, a few after. */
function busyTimeline() {
  const day = (i: number) => new Date(Date.UTC(2025, 0, 1 + i));
  const rows: Record<string, unknown>[] = Array.from({ length: 60 }, (_, i) => ({
    id: `t-${i}`,
    title: `Site visit ${i}`,
    occurredOn: day(i),
    status: "pending",
    description: null,
    documentId: null,
  }));
  rows.push({
    id: "t-payment",
    title: "Fourth payment of £500,000",
    occurredOn: new Date("2025-05-03T00:00:00Z"),
    status: "completed",
    description: "Romano paid the fourth instalment by bank transfer.",
    documentId: "doc-affidavit",
  });
  for (let i = 0; i < 5; i++) rows.push({ id: `t-late-${i}`, title: `Hearing ${i}`, occurredOn: new Date(Date.UTC(2025, 6, 1 + i)), status: "pending" });
  return rows;
}

/** Every pane empty but the ones given. */
function panes(lists: Record<string, Record<string, unknown>[]>) {
  for (const adapter of TERMINAL_EDIT_ADAPTERS) stub(adapter, "list", async () => lists[adapter.key] ?? []);
  stub(ChatTerminalEditSvc, "documentNames", async (ids: string[]) =>
    new Map(ids.includes("doc-affidavit") ? [["doc-affidavit", "02_Complaint_Affidavit_Daniel_Romano.docx"]] : []),
  );
}

const timelineOf = (entries: EditCatalogEntry[]) => entries.find((e) => e.target === "timelineEntry")!;

describe("ranking pane items by the message", () => {
  it("reads amounts, day-and-month dates and names from the message", () => {
    const terms = messageTerms(USER_MESSAGE).map((t) => t.term);
    expect(terms).to.include.members(["-05-30", "-05-03", "500000", "daniel", "romano", "payment"]);
    // The days are read as dates, not as numbers that match any 3 or 30.
    expect(terms).not.to.include.members(["30", "3"]);
    expect(messageTerms("moved to 3rd of June 2025").map((t) => t.term)).to.include.members(["-06-03", "2025"]);
  });

  it("matches a written-out date and a grouped amount in a row against their ISO and plain forms", () => {
    const hay = rowHaystack(["Fourth payment of £500,000", "Paid on 3 May"]);
    expect(hay).to.include("500000").and.include("-05-03");
    expect(rowHaystack(["Payment of £1,500,000"])).not.to.match(/(?<![\d.])500000(?!\d)/);
  });

  it("lists what the message names first, within the per-pane and total caps", () => {
    const busy = Array.from({ length: 70 }, (_, i) => rowHaystack([`Row ${i}`, `2025-01-${String((i % 28) + 1).padStart(2, "0")}`]));
    busy[65] = rowHaystack(["Fourth payment of £500,000", "2025-05-03"]);
    const others = Array.from({ length: 6 }, () => Array.from({ length: 50 }, (_, i) => rowHaystack([`Other ${i}`])));
    const { picked } = rankCatalogRows(USER_MESSAGE, [busy, ...others]);
    expect(picked[0]).to.include(65);
    for (const p of picked) expect(p.length).to.be.at.most(EDIT_CATALOG_MAX_ITEMS);
    expect(picked.reduce((n, p) => n + p.length, 0)).to.equal(EDIT_CATALOG_MAX_TOTAL_ITEMS);
    // The rest is shared out across the panes, not handed to the first one.
    for (const p of picked) expect(p.length).to.be.at.least(15);
    // Each pane's picks keep stored order.
    expect(picked[0]).to.deep.equal([...picked[0]].sort((a, b) => a - b));
  });
});

describe("ChatTerminalEditSvc.catalog", () => {
  it("lists the 3 May payment on a timeline longer than one pane may list, with its source document", async () => {
    panes({ timelineEntry: busyTimeline() });
    const { entries, items } = await ChatTerminalEditSvc.catalog("c-1", USER_MESSAGE);
    const timeline = timelineOf(entries);
    expect(timeline.items.length).to.equal(EDIT_CATALOG_MAX_ITEMS);
    const payment = timeline.items.find((i) => i.values.title === "Fourth payment of £500,000");
    expect(payment).to.deep.include({ source: "02_Complaint_Affidavit_Daniel_Romano.docx" });
    expect(payment!.values.occurredOn).to.equal("2025-05-03");
    expect(items.get(payment!.ref)!.row.id).to.equal("t-payment");
    // Without the message the first 40 in stored order are listed, and the payment is not among them.
    const plain = await ChatTerminalEditSvc.catalog("c-1");
    expect(timelineOf(plain.entries).items.some((i) => i.values.title === "Fourth payment of £500,000")).to.equal(false);
  });

  it("still lists every pane, with nothing in it, so the extractor can add to an empty one", async () => {
    panes({});
    const { entries } = await ChatTerminalEditSvc.catalog("c-1", USER_MESSAGE);
    expect(entries.map((e) => e.target)).to.deep.equal(TERMINAL_EDIT_ADAPTERS.map((a) => a.key));
    expect(entries.every((e) => e.items.length === 0)).to.equal(true);
  });
});

describe("ChatTerminalEditSvc.propose on a correction", () => {
  it("asks Jev a question that counts corrections and covers the timeline", async () => {
    process.env.USE_CHAT_TERMINAL_EDITS = "true";
    let question = "";
    stub(typesafe, "jevAsk", async (_feature: string, input: { questions: { edit: unknown } }) => {
      question = JSON.stringify(input.questions.edit);
      return { answers: { edit: { noul: 0.1 } } };
    });
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "What does the third payment prove?" });
    expect(question).to.include("correction").and.include("timeline events").and.include("not May 3").and.include("cross-examination");
  });

  it("proposes moving the fourth payment from 3 May to 30 May for the user's own words", async () => {
    process.env.USE_CHAT_TERMINAL_EDITS = "true";
    panes({ timelineEntry: busyTimeline(), witness: [{ id: "w-1", name: "Daniel Romano", role: "Claimant", status: "READY" }] });
    stub(typesafe, "jevAsk", async () => ({ answers: { edit: { noul: 0.82 } } }));
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    let prompt = "";
    stub(chatWonder, "callChatWonderRest", async (p: string) => {
      prompt = p;
      // What a correct extractor does with the listed items: find the payment, keep its year.
      const data = JSON.parse(p.slice(p.indexOf("\n") + 1)) as { terminal: EditCatalogEntry[] };
      const payment = timelineOf(data.terminal).items.find((i) => String(i.values.title).includes("£500,000"))!;
      const year = String(payment.values.occurredOn).slice(0, 4);
      return { response: JSON.stringify({ edit: { target: "timelineEntry", action: "edited", ref: payment.ref, values: { occurredOn: `${year}-05-30` } } }) };
    });
    const outcome = await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE });
    expect(outcome.kind).to.equal("proposed");
    if (outcome.kind !== "proposed") return;
    expect(outcome.proposal).to.deep.include({ target: "timelineEntry", action: "edited", itemId: "t-payment", label: "Fourth payment of £500,000" });
    expect(outcome.proposal.changes).to.deep.equal([{ field: "occurredOn", from: "2025-05-03", to: "2025-05-30" }]);
    expect(prompt).to.include("A correction").and.include("without a year").and.include(USER_MESSAGE.slice(0, 40));
    expect(ChatTerminalEditSvc.contextFor(outcome)).to.include("2025-05-03 → 2025-05-30");
  });

  it("gives up as no edit when Jev or the extractor never answers", async () => {
    process.env.USE_CHAT_TERMINAL_EDITS = "true";
    process.env.CHAT_TERMINAL_EDIT_TIMEOUT_MS = "30";
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(typesafe, "jevAsk", () => new Promise(() => {}));
    const started = Date.now();
    expect(await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE })).to.deep.equal({ kind: "none" });
    expect(Date.now() - started).to.be.below(1000);
    delete process.env.CHAT_TERMINAL_EDIT_TIMEOUT_MS;
    expect(ChatTerminalEditSvc.proposeTimeoutMs()).to.equal(90_000);
    expect(ChatTerminalEditSvc.headStartMs()).to.equal(8000);
  });

  it("lets the reply start after the head start, telling it only that a card may follow", async () => {
    process.env.CHAT_TERMINAL_EDIT_HEAD_START_MS = "20";
    try {
      let finish!: (o: { kind: "none" }) => void;
      const slow = new Promise<{ kind: "none" }>((resolve) => (finish = resolve));
      const early = await ChatTerminalEditSvc.headStart(slow);
      expect(early).to.deep.equal({ kind: "pending" });
      const context = ChatTerminalEditSvc.contextFor(early);
      expect(context).to.include("may ask to change").and.include("Do not say that anything was updated");
      finish({ kind: "none" });
      expect(await ChatTerminalEditSvc.headStart(Promise.resolve({ kind: "ambiguous" as const }))).to.deep.equal({ kind: "ambiguous" });
    } finally {
      delete process.env.CHAT_TERMINAL_EDIT_HEAD_START_MS;
    }
  });

  it("reads a message plainly worded as a correction even when Jev fails or scores it low", async () => {
    process.env.USE_CHAT_TERMINAL_EDITS = "true";
    panes({ timelineEntry: busyTimeline() });
    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(chatWonder, "getChatWonderSessionId", async () => "session");
    let extractorCalls = 0;
    stub(chatWonder, "callChatWonderRest", async () => {
      extractorCalls++;
      return { response: '{"edit":null}' };
    });
    stub(typesafe, "jevAsk", async () => {
      throw new Error("Jev down");
    });
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE });
    stub(typesafe, "jevAsk", async () => ({ answers: { edit: { noul: 0.3 } } }));
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE });
    expect(extractorCalls).to.equal(2);
    // A question still costs only the Jev call.
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "What does the fourth payment prove?" });
    expect(extractorCalls).to.equal(2);
  });

  it("knows a correction or an instruction from a question by its wording", () => {
    for (const yes of [
      USER_MESSAGE,
      "The hearing date should read 12 June",
      "it was £450,000, not £500,000",
      "mark M. Reyes as adverse",
      "please fix the date of the second payment",
      "Remove the risk about limitation",
      "add a witness called Elaine Tan",
    ])
      expect(looksLikeEditRequest(yes), yes).to.equal(true);
    for (const no of ["What does the third payment prove?", "Draft a letter before action to Garo", "Is the claim time-barred?", "Summarise the timeline"])
      expect(looksLikeEditRequest(no), no).to.equal(false);
  });

  it("reads Korean edit requests and corrections, and leaves Korean questions and drafting to Jev", () => {
    for (const yes of [
      '법적 쟁점 패널에 "임대인의 3·4월분 손해 주장이 인정되는지"를 미결 쟁점으로 추가해 주세요.',
      "타임라인에 2026년 3월 20일 회신 수령 일정을 추가해줘",
      "증인 김서연을 적대적 증인으로 표시하세요",
      "계약금 지급일은 2월 1일이 아니라 2월 3일입니다",
      "손해배상 금액을 1,200만원으로 수정해 주세요",
      "보증금 액수가 잘못 기재되어 있어요",
    ])
      expect(looksLikeEditRequest(yes), yes).to.equal(true);
    for (const no of [
      "업로드된 문서들 사이에 서로 모순되는 사실이 있나요?",
      "임대인에게 보낼 내용증명 초안을 작성해 주세요",
      "보증금 반환 청구가 가능한가요?",
      "타임라인을 요약해 주세요",
    ])
      expect(looksLikeEditRequest(no), no).to.equal(false);
  });

  it("tells the extractor how corrections and yearless dates work", () => {
    const instruction = terminalEditInstruction();
    expect(instruction).to.include('"edited" action on the item that records that fact');
    expect(instruction).to.include("takes the year of the field's current value");
    expect(instruction).to.include("never fields to set");
    expect(terminalEditAdapter("timelineEntry")!.fields).to.include("occurredOn");
  });
});

describe("ChatTerminalEditSvc.propose explains every skip in the log", () => {
  it("logs why no card was offered: flag off, client workspace, or below the intent threshold", async () => {
    const logger = (await import("../src/utils/logger")).default;
    const lines: { message: string; meta: Record<string, unknown> }[] = [];
    stub(logger, "info", (message: string, meta: Record<string, unknown>) => {
      lines.push({ message, meta });
      return logger;
    });
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE });
    expect(lines.map((l) => l.message)).to.include("Chat Terminal edit skipped: USE_CHAT_TERMINAL_EDITS is not true");

    process.env.USE_CHAT_TERMINAL_EDITS = "true";
    stub(CaseRepo, "isClientWorkspaceCase", async () => true);
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: USER_MESSAGE });
    expect(lines.map((l) => l.message)).to.include("Chat Terminal edit skipped: a client's workspace case");

    stub(CaseRepo, "isClientWorkspaceCase", async () => false);
    stub(typesafe, "jevAsk", async () => ({ answers: { edit: { noul: 0.42 } } }));
    await ChatTerminalEditSvc.propose({ caseId: "c-1", userId: "u-1", message: "What does the fourth payment prove?" });
    const gate = lines.find((l) => l.message === "Chat Terminal edit skipped: not read as an edit request");
    expect(gate?.meta).to.include({ probability: 0.42, threshold: 0.6 });
  });
});

describe("ChatTerminalEditSvc.catalog names items whose name isn't a field", () => {
  it("lists a contradiction, a missing item and a document's evidence rating with their names", async () => {
    panes({
      contradiction: [{ id: "x-1", factKey: "shipment date", leftValue: "1 June", rightValue: "1 July", status: "OPEN", resolutionNote: null }],
      missingEvidence: [{ id: "m-1", label: "Bank confirmation for the fourth payment", status: "OPEN", resolutionNote: null }],
      evidenceRating: [{ id: "d-1", name: "02_Complaint_Affidavit_Daniel_Romano.docx", needsVerify: true, privilegeStatus: "NONE" }],
      witness: [{ id: "w-1", name: "Daniel Romano", status: "OUTSTANDING" }],
    });
    const { entries } = await ChatTerminalEditSvc.catalog("c-1", "the bank confirmation is no longer missing");
    const first = (target: string) => entries.find((e) => e.target === target)!.items[0];
    expect(first("contradiction").label).to.equal("shipment date: 1 June vs 1 July");
    expect(first("missingEvidence").label).to.equal("Bank confirmation for the fourth payment");
    expect(first("evidenceRating").label).to.equal("02_Complaint_Affidavit_Daniel_Romano.docx");
    // A name that is already one of the fields isn't repeated.
    expect(first("witness")).to.not.have.property("label");
    expect(terminalEditInstruction()).to.include('"label", "in" and "source" only help recognise it');
  });
});
