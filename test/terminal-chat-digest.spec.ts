/** What a case chat turn is told about the Terminal's panes (formatTerminalDigest), and the gate that
 * keeps it off client-app cases (CaseSnapshotSvc.chatDigest). No DB: the snapshot is a plain object
 * and the repository and snapshot reads are monkeypatched. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { formatTerminalDigest, TERMINAL_CHAT_DIGEST_MAX_ROWS, type TerminalDigestSnapshot } from "../src/utils/terminal-chat-digest";
import CaseSnapshotSvc from "../src/services/case-snapshot.service";
import CaseRepo from "../src/repositories/case.repository";
import CaseAccess from "../src/utils/case-access";

const empty = (): TerminalDigestSnapshot =>
  ({
    findings: [],
    risks: [],
    witnesses: [],
    evidence: { matrix: [], contradictions: [] },
    missingEvidence: [],
    timeline: [],
    dates: [],
    procedure: { deadlines: [], items: [], requiredConfirmations: [] },
    decisions: [],
    theories: [],
    law: { citations: [], authorities: [], summary: null },
    outlook: null,
    reconstruction: null,
    redTeamAssessment: null,
  }) as unknown as TerminalDigestSnapshot;

const finding = (category: string, label: string, tag: string | null = null) => ({ category, label, tag, detail: null });

describe("formatTerminalDigest", () => {
  it("says nothing for a case whose panes are all empty", () => {
    expect(formatTerminalDigest(empty())).to.equal("");
  });

  it("lists each pane under its Terminal title, in priority order, skipping empty panes", () => {
    const snapshot = {
      ...empty(),
      findings: [finding("WEAKNESS", "No signed contract", "MATERIAL"), finding("LEGAL_ISSUE", "Illegal dismissal")],
      witnesses: [{ name: "M. Reyes", role: "Supervisor", status: "ADVERSE", calledBy: null, summary: null }],
      risks: [
        { title: "Late filing", severity: "LOW", status: "ACCEPTED" },
        { title: "Prescription", severity: "FATAL", status: "OPEN" },
      ],
    } as unknown as TerminalDigestSnapshot;
    const text = formatTerminalDigest(snapshot);
    expect(text).to.contain("Legal Issues:\n- Illegal dismissal");
    expect(text).to.contain("Weaknesses:\n- No signed contract — [MATERIAL]");
    expect(text).to.contain("Witnesses:\n- M. Reyes — Supervisor — ADVERSE");
    // Open risks first.
    expect(text).to.contain("Risks:\n- Prescription — FATAL, OPEN\n- Late filing — LOW, ACCEPTED");
    expect(text.indexOf("Legal Issues")).to.be.lessThan(text.indexOf("Weaknesses"));
    expect(text.indexOf("Weaknesses")).to.be.lessThan(text.indexOf("Witnesses"));
    expect(text).to.not.contain("Strengths");
  });

  it("counts a busy pane's extra rows instead of listing them", () => {
    const many = Array.from({ length: TERMINAL_CHAT_DIGEST_MAX_ROWS + 3 }, (_, i) => finding("STRENGTH", `Point ${i}`));
    const text = formatTerminalDigest({ ...empty(), findings: many } as unknown as TerminalDigestSnapshot);
    expect(text).to.contain(`- Point ${TERMINAL_CHAT_DIGEST_MAX_ROWS - 1}`);
    expect(text).to.not.contain(`- Point ${TERMINAL_CHAT_DIGEST_MAX_ROWS}\n`);
    expect(text).to.contain("- …and 3 more");
  });

  it("over budget, cuts the pane that crosses the line on a row and names the panes left out", () => {
    const snapshot = {
      ...empty(),
      findings: Array.from({ length: 10 }, (_, i) => finding("LEGAL_ISSUE", `Issue number ${i} with some length`)),
      theories: [{ title: "Constructive dismissal", status: "ACTIVE", thesis: "The transfer was a demotion." }],
      law: { citations: [], authorities: [{ title: "Art. 297", citation: "Labor Code", stance: "SUPPORTS" }], summary: null },
    } as unknown as TerminalDigestSnapshot;
    const text = formatTerminalDigest(snapshot, 250);
    expect(text).to.contain("- Issue number 0 with some length");
    expect(text).to.not.contain("Issue number 9");
    expect(text).to.contain("- …");
    expect(text).to.contain("(Left out for length: Theories, Law & Precedent.)");
    // Every listed row is whole.
    for (const line of text.split("\n").filter((l) => l.startsWith("- Issue"))) expect(line).to.match(/length$/);
  });

  it("names a pane left out whole when not even its first row fits", () => {
    const snapshot = {
      ...empty(),
      findings: [finding("LEGAL_ISSUE", "x".repeat(300))],
    } as unknown as TerminalDigestSnapshot;
    expect(formatTerminalDigest(snapshot, 100)).to.contain("(Left out for length: Legal Issues.)");
  });

  it("excerpts prose panes rather than sending them whole", () => {
    const narrative = "word ".repeat(400);
    const text = formatTerminalDigest({ ...empty(), reconstruction: { narrative } } as unknown as TerminalDigestSnapshot);
    const line = text.split("\n").find((l) => l.startsWith("- word"))!;
    expect(line.length).to.be.lessThan(620);
    expect(line.endsWith("…")).to.equal(true);
  });
});

describe("CaseSnapshotSvc.chatDigest", () => {
  const original = { isClient: CaseRepo.isClientWorkspaceCase, get: CaseSnapshotSvc.get, access: CaseAccess.loadAccessibleCase };
  beforeEach(() => {
    // The digest checks access itself, since a cached digest skips CaseSnapshotSvc.get.
    CaseAccess.loadAccessibleCase = (async () => ({})) as any;
  });
  afterEach(() => {
    CaseRepo.isClientWorkspaceCase = original.isClient;
    CaseSnapshotSvc.get = original.get;
    CaseAccess.loadAccessibleCase = original.access;
  });

  it("reads a lawyer case's Terminal with the asker's access", async () => {
    const asked: [string, string][] = [];
    CaseRepo.isClientWorkspaceCase = async () => false;
    CaseSnapshotSvc.get = (async (caseId: string, userId: string) => (
      asked.push([caseId, userId]), { ...empty(), findings: [finding("STRENGTH", "Payslips on file")] }
    )) as any;
    expect(await CaseSnapshotSvc.chatDigest("case-1", "ana")).to.contain("Strengths:\n- Payslips on file");
    expect(asked).to.deep.equal([["case-1", "ana"]]);
  });

  it("sends nothing for a client-app case, without reading the Terminal", async () => {
    let read = false;
    CaseRepo.isClientWorkspaceCase = async () => true;
    CaseSnapshotSvc.get = (async () => ((read = true), empty())) as any;
    expect(await CaseSnapshotSvc.chatDigest("case-1", "ana")).to.equal("");
    expect(read).to.equal(false);
  });
});
