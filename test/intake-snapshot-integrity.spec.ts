import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import type { CaseIntake } from "../src/types/client-intake";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import CaseAreaSvc from "../src/services/case-area.service";
import CaseAccess from "../src/utils/case-access";

const model = require("../src/utils/chatWonder");
const documentContext = require("../src/services/intake-document-context");
const cleanups: (() => void)[] = [];
function stub(target: any, key: string, fn: Function) {
  const original = target[key];
  target[key] = fn;
  cleanups.push(() => { target[key] = original; });
}

describe("intake snapshot integrity", () => {
  const source = { id: "c", caseName: "Delivery", caseAreas: [], ukJurisdiction: null, jurisdiction: null,
    outsideUk: false, notes: null, clientSide: null, lawyerReadiness: null,
    parties: [{ name: "Robin", designation: "Opposing party", intakeToolDraft: true },
      { name: "Manual Co", designation: "Opposing party", intakeToolDraft: false }],
    documents: [{ id: "d", name: "Receipt", ragStatus: "READY", extractionRevision: "v1", clientNote: null }] };
  let messages: { id: string; role: string; content: string; createdAt: Date }[];
  let output: object;
  let stored: { data: CaseIntake; generatedAt: Date; fingerprint: string } | null;
  let read: (prompt: string) => Promise<object>;
  let withdrawals: { id: string; quote: string }[];
  let promptSeen: string;
  let receipt: string;
  const refresh = () => ClientIntakeSvc.runQueued(source.id, "user");
  beforeEach(() => {
    stored = null;
    withdrawals = [];
    receipt = "Receipt says £15";
    source.documents[0]!.extractionRevision = "v1";
    messages = [{ id: "opening", role: "user", content: "Robin witnessed it. I paid £12 in York. I want a refund.", createdAt: new Date(1) }];
    output = { people: [{ name: "Robin", kind: "witness", role: "Witness", sources: ["M1"] }],
      facts: [{ text: "I paid £12 in York.", sources: ["M1"] }, { text: "Receipt says £15", sources: ["D1"] }],
      goals: [{ text: "I want a refund.", sources: ["M1"] }],
      conflicts: [{ description: "Different amounts", sources: ["M1", "D1"] }] };
    read = async () => output;
    stub(AiGenerationLockSvc, "finishWith", async (_case: string, _kind: string, work: Function) => work());
    stub(ClientIntakeSvc, "scheduleAuto", async () => {});
    stub(ClientIntakeRepo, "findCaseForIntake", async () => structuredClone(source));
    stub(ClientIntakeRepo, "find", async () => structuredClone(stored));
    stub(ClientIntakeRepo, "saveResult", async (_id: string, result: any) => { stored = structuredClone({ ...result, generatedAt: new Date() }); });
    stub(IntakeChatRepo, "listByCase", async () => structuredClone(messages));
    stub(CaseAreaSvc, "refsOf", async () => []);
    stub(CaseAccess, "resolveTenantCode", async () => "UK");
    stub(documentContext, "intakeDocumentContext", async () => "Receipt says £15");
    stub(require("../src/utils/case-document-excerpts"), "buildFactExcerptPack", async () => ({
      text: receipt, passages: [{ id: "chunk", caseDocumentId: "d", pageNumber: 1, chunkIds: ["chunk"], text: receipt }],
    }));
    stub(model, "getChatWonderSessionId", async () => "double");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.includes("Verify each proposed claim")) {
        const rows = JSON.parse(prompt.split("\n").at(-1)!);
        return { response: JSON.stringify({ supported: rows.filter((r: { claim: string }) =>
          ["Different amounts", "Robin · Opponent"].includes(r.claim)).map((r: { id: string }) => r.id) }) };
      }
      if (prompt.includes("Review the quoted current case details")) return { response: JSON.stringify({ withdrawn: withdrawals }) };
      promptSeen = prompt;
      return { response: JSON.stringify(await read(prompt)) };
    });
  });
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  it("publishes only claims supported in their actual revision and keeps page, quote and chunk together", async () => {
    receipt = "The studio did not collect £92. A notice might be filed.";
    output = { summary: "A notice was filed for £612.", missing: [
      { question: "Who paid the £612 filing fee?", why: "The court collected this fee on filing." },
    ], facts: [
      { text: receipt, sources: ["D1 p.1"] },
      { text: receipt, sources: ["D1 p.99"] },
      { text: "A £612 fee was collected.", sources: ["D1 p.99", "M1"] },
      { text: "The studio collected £92.", sources: [{ passage: "P1", quote: "collect £92" }] },
      { text: "A notice was filed.", sources: ["D1 p.1"] },
    ] };
    await refresh();
    expect(stored!.data.facts.map(f => f.text)).to.deep.equal([receipt]);
    expect(stored!.data.facts[0]!.sources).to.have.length(1);
    expect(stored!.data.facts[0]!.sources[0]).to.deep.include({ documentId: "d", extractionRevision: "v1",
      chunkIds: ["chunk"], quote: receipt, page: 1 });
    expect(stored!.data.summary).not.to.include("612");
    expect(stored!.data.missing).to.be.empty;
  });

  it("supersedes the receipt's reading and preserves the independent client account", async () => {
    await refresh();
    const firstFingerprint = stored!.fingerprint;
    source.documents[0]!.extractionRevision = "v2";
    receipt = "Receipt says £17";
    output = { facts: [{ text: receipt, sources: ["D1 p.1"] }] };
    await refresh();
    expect(stored!.fingerprint).not.to.equal(firstFingerprint);
    expect(stored!.data.facts.map(f => f.text)).to.deep.equal([receipt, "I paid £12 in York."]);
    expect(stored!.data.conflicts).to.be.empty;
  });

  it("preserves the previous snapshot and reports an unsuccessful rebuild if the independent reader is unavailable", async () => {
    await refresh();
    const old = structuredClone(stored);
    source.documents[0]!.extractionRevision = "v2";
    output = { facts: [{ text: "The amount owed was £612.", sources: ["D1 p.1"] }] };
    const normal = model.callChatWonderRest;
    stub(model, "callChatWonderRest", (prompt: string, ...args: unknown[]) => {
      if (prompt.includes("Verify each proposed claim")) throw new Error("Independent reader unavailable");
      return normal(prompt, ...args);
    });
    expect(await refresh().then(() => null, e => e.code)).to.equal("INTAKE_GENERATION_FAILED");
    expect(stored).to.deep.equal(old);
  });

  it("discards a worker reading a document that changed or was removed while the model was running", async () => {
    const original = structuredClone(source.documents);
    try {
      for (const change of ["revision", "removed"]) {
        source.documents.splice(0, source.documents.length, ...structuredClone(original));
        read = async () => {
          if (change === "removed") source.documents.splice(0); else source.documents[0]!.extractionRevision = "v2";
          return { facts: [{ text: receipt, sources: ["D1 p.1"] }] };
        };
        await refresh();
        expect(stored, change).to.be.null;
      }
    } finally {
      source.documents.splice(0, source.documents.length, ...original);
    }
  });

  it("keeps manual participants and derives a tool candidate's role from the client message", async () => {
    await refresh();
    expect(promptSeen).to.include("Manual Co (Opposing party)").and.not.include("Robin (Opposing party)");
    expect(stored!.data.formFields.opponents!.map(p => p.name)).to.deep.equal(["Manual Co"]);
    expect(stored!.data.formFields.witnesses[0]!.sources.map(s => s.kind)).to.deep.equal(["CLIENT"]);
  });

  it("keeps cited claims, goals, witnesses and independent conflicts when a later reading omits them", async () => {
    await refresh();
    const first = stored!.data;
    messages.push({ id: "help", role: "user", content: "Can a receipt help?", createdAt: new Date(2) });
    output = { summary: "A delivery dispute", facts: [] };
    await refresh();
    for (const group of ["facts", "goals", "conflicts"] as const) expect(stored!.data[group]).to.deep.equal(first[group]);
    expect(stored!.data.formFields.clientGoals).to.deep.equal(first.goals);
    expect(stored!.data.formFields.witnesses).to.deep.equal(first.formFields.witnesses);
    const removed = source.documents.splice(0);
    try {
      await refresh();
      expect(stored!.data.facts.map(f => f.text)).to.deep.equal(["I paid £12 in York."]);
      expect(stored!.data.conflicts).to.be.empty;
    } finally { source.documents.push(...removed); }
  });

  it("keeps the client's corrected role and exposes a document's contrary attribution", async () => {
    receipt = "Robin is listed as the opponent.";
    output = { people: [{ name: "Robin", kind: "opponent", role: "Opponent", sources: ["D1"] }] };
    await refresh();
    messages.push({ id: "role", role: "user", content: "Robin was my witness.", createdAt: new Date(2) });
    output = { people: [{ name: "Robin", kind: "witness", role: "Witness", sources: ["M2"] }] };
    await refresh();
    expect(stored!.data.formFields.witnesses.map(p => p.name)).to.deep.equal(["Robin"]);
    expect(stored!.data.conflicts[0]?.sources.map(s => s.kind)).to.deep.equal(["DOCUMENT", "CLIENT"]);
  });

  it("retires citations to an in-place changed message and retains the separate receipt", async () => {
    await refresh();
    messages[0]!.content = "A different voice transcription";
    output = { summary: "Revised account" };
    await refresh();
    expect(stored!.data.facts.map(f => f.text)).to.deep.equal(["Receipt says £15"]);
    expect(stored!.data.goals).to.be.empty;
  });

  it("withdraws the client's superseded fact on a later cited correction and keeps the documentary account", async () => {
    await refresh();
    const first = stored!.data.facts[0]!;
    const text = "I meant Leeds, not York.";
    messages.push({ id: "correction", role: "user", content: text, createdAt: new Date(2) });
    withdrawals = [{ id: first.id, quote: text }];
    output = { summary: "Delivery in Leeds", facts: [{ text: "I paid £12 in Leeds.", sources: ["M2"] }] };
    await refresh();
    expect(stored!.data.facts.map(f => f.text)).to.deep.equal(["I paid £12 in Leeds.", "Receipt says £15"]);
    expect(stored!.data.goals).to.have.length(1);
    expect(stored!.data.conflicts).to.have.length(1);
  });

  it("discards a delayed reading after a newer client turn has already been filed", async () => {
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    read = async () => { started(); await barrier; return { facts: [{ text: "I paid £12 in York.", sources: ["M1"] }] }; };
    const slow = refresh();
    await waiting;
    messages.push({ id: "correction", role: "user", content: "I meant Leeds.", createdAt: new Date(2) });
    read = async () => ({ facts: [{ text: "I meant Leeds.", sources: ["M2"] }] });
    await refresh();
    release();
    await slow;
    expect(stored!.data.summary).to.equal("I meant Leeds.");
  });
});
