/** The evidence step's suggestions (ClientEvidenceSvc, /api/client/cases/:caseId/evidence-suggestions)
 * and its pure half (utils/client-evidence-plan.ts). No live Postgres: repositories and services are
 * monkeypatched on their CommonJS module objects, same idiom as test/client-questions.spec.ts. */
import { expect } from "chai";
import CaseAccess from "../src/utils/case-access";
import { describe, it, beforeEach, afterEach } from "mocha";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientEvidenceSvc, { stateOf } from "../src/services/client-evidence.service";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import CaseAreaSvc from "../src/services/case-area.service";
import HttpError from "../src/utils/http-error";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import MissingEvidenceRepo from "../src/repositories/missing-evidence.repository";
import IntakeChatRepo from "../src/repositories/intake-chat.repository";
import ConsentRepo from "../src/repositories/consent.repository";
import * as chatWonder from "../src/utils/chatWonder";
import { CLIENT_INTAKE_EVIDENCE_NOTE } from "../src/constants/missing-evidence.constants";
import { MAX_SUGGESTIONS, NOTE_MAX_CHARS, NOTE_TARGET_CHARS, buildEvidencePrompt, buildNotePrompt, generalSuggestions, parseEvidenceReply, parseNoteReply, readFits, readNoteReply } from "../src/utils/client-evidence-plan";
import ConsentSvc from "../src/services/consent.service";
import * as noteDecisions from "../src/services/client-note-review.service";
import DocumentNoteRepo, { sealDocumentNote } from "../src/repositories/document-note.repository";
import DocumentSvc from "../src/services/document.service";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import ClientIntakeSvc, { fingerprintOf } from "../src/services/client-intake.service";
import * as excerpts from "../src/utils/case-document-excerpts";
import { buildIntakePrompt } from "../src/utils/client-intake-extract";
import { ALLOWED_DOCUMENT_EXTENSIONS, MEDIA_DOCUMENT_EXTENSIONS, MEDIA_DOCUMENT_MIME_TYPES } from "../src/constants/document-upload.constants";

const stashed: (() => void)[] = [];
function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  stashed.push(() => saved.forEach(([k, v]) => ((target as any)[k] = v)));
}

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code };
  }
}

const UK: ClientWorkspace = { id: "org-1", role: "OWNER", tenantCode: "UK" };
const CASE_ID = "case-1";
const STORY = "My manager let me go on 3 March with no written notice. They still owe me two months' pay.";

const row = (over: Record<string, unknown> = {}) => ({
  status: "OPEN",
  id: "gap-1",
  caseId: CASE_ID,
  label: "Payslips",
  detail: "Shows the pay they still owe you.",
  suggestedSource: "photos",
  notes: CLIENT_INTAKE_EVIDENCE_NOTE,
  filledByDocumentId: null,
  clientDismissedAt: null,
  ...over,
});

describe("Client evidence", () => {
  afterEach(() => {
    while (stashed.length) stashed.pop()!();
  });

  describe("parseEvidenceReply", () => {
    it("keeps the AI's suggestions in order, with a known source, at most five", () => {
      const reply = JSON.stringify({
        suggestions: [
          { title: "Payslips", why: "Shows the pay they still owe you.", source: "photos" },
          { title: "Messages from your manager", why: "Shows how you were let go.", source: "email" },
          { title: "payslips", why: "A repeat.", source: "photos" },
          { title: "Your contract", why: "Shows what was agreed.", source: "a fax" },
          { title: "What your manager said", why: "Only you remember it.", source: "memo" },
          { title: "Bank statements", why: "Shows the pay that stopped.", source: "files" },
          { title: "One too many", why: "", source: "files" },
        ],
      });
      const { suggestions, fromAi } = parseEvidenceReply(reply, "en");
      expect(fromAi).to.equal(true);
      expect(suggestions).to.have.length(MAX_SUGGESTIONS);
      expect(suggestions.map((s) => [s.title, s.source])).to.deep.equal([
        ["Payslips", "photos"],
        ["Messages from your manager", "email"],
        ["Your contract", "files"],
        ["What your manager said", "memo"],
        ["Bank statements", "files"],
      ]);
    });

    it("leaves out suggestions in another language, and keeps a title whose why is", () => {
      const reply = JSON.stringify({
        suggestions: [
          { title: "工資單", why: "顯示欠款。", source: "photos" },
          { title: "Payslips", why: "顯示欠款。", source: "photos" },
          { title: "Messages from HR", why: "Shows when you were let go.", source: "email" },
        ],
      });
      const { suggestions } = parseEvidenceReply(reply, "en");
      expect(suggestions).to.deep.equal([
        { title: "Payslips", why: "", source: "photos" },
        { title: "Messages from HR", why: "Shows when you were let go.", source: "email" },
      ]);
    });

    it("uses the app's general suggestions, in the story's language, when too few are usable", () => {
      expect(parseEvidenceReply("not json", "en")).to.deep.equal({ suggestions: generalSuggestions("en"), fromAi: false });
      const one = parseEvidenceReply(JSON.stringify({ suggestions: [{ title: "Payslips", why: "", source: "photos" }] }), "ko");
      expect(one.fromAi).to.equal(false);
      expect(one.suggestions[0]!.title).to.equal("상대방과 주고받은 메시지");
    });
  });

  describe("buildEvidencePrompt", () => {
    it("names the story's language, the documents already there, and the sources to choose from", () => {
      const prompt = buildEvidencePrompt({ tenantCode: "KR", caseDetails: "Known case details: …", conversation: `Client: ${STORY}`, documents: ["contract.pdf"], today: "2026-03-05", language: "ko" });
      expect(prompt).to.include("in Korean only");
      expect(prompt).to.include("Documents already on the case: contract.pdf");
      expect(prompt).to.include(`Client: ${STORY}`);
      expect(prompt).to.include('"memo"');
      expect(prompt).to.include("must not predict an outcome");
    });
  });

  describe("stateOf", () => {
    it("shows each suggestion as open, added (a document fills it) or dismissed, and counts them", () => {
      const state = stateOf([
        row({ id: "a" }),
        row({ id: "b", filledByDocumentId: "doc-1", clientDismissedAt: new Date() }),
        row({ id: "c", clientDismissedAt: new Date(), suggestedSource: "unknown" }),
      ] as any);
      expect(state.suggestions.map((s) => [s.id, s.state, s.source, s.documentId])).to.deep.equal([
        ["a", "OPEN", "photos", null],
        ["b", "ADDED", "photos", "doc-1"],
        ["c", "DISMISSED", "files", null],
      ]);
      expect(state).to.deep.include({ added: 1, open: 1 });
    });
  });

  describe("independently attached proof", () => {
    const titles = ["Deposit payment receipt", "Tenancy agreement", "Cleaning invoice", "Move-out photos", "Landlord messages"];
    const gaps = (labels: string[]) => labels.map((label, i) => ({
      ...row(), id: `suggestion-${i}`, label, status: "OPEN", severity: "MODERATE", createdAt: new Date(i),
      filledAt: null, filledViaIntake: false,
    }));
    let suggestions = gaps(titles);
    let files: { id: string; name: string; caseId: string; evidenceSuggestionId: string | null; createdAt: Date }[];
    const attach = (name: string, evidenceSuggestionId: string | null = null) => {
      const file = { id: `doc-${files.length}`, name, evidenceSuggestionId, caseId: CASE_ID, createdAt: new Date(files.length) };
      files.push(file);
      return file.id;
    };
    beforeEach(() => {
      suggestions = gaps(titles);
      files = [];
      stash(ClientCaseSvc, ["load"]);
      stash(prisma.caseMissingEvidence, ["findMany"]);
      stash(prisma.document, ["findMany"]);
      (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, documents: files });
      (prisma.caseMissingEvidence as any).findMany = async () => suggestions;
      (prisma.document as any).findMany = async () => files;
    });

    it("counts the story's deposit receipt once in the evidence banner and the overview, and reopens it after removal", async () => {
      attach("receipt.pdf");
      attach("electricity-payment-receipt.pdf");
      attach("email-requesting-deposit-receipt.pdf");
      expect(await ClientEvidenceSvc.read(UK, CASE_ID)).to.deep.include({ open: 5, added: 0 });
      const documentId = attach("Leeds-tenancy-deposit-receipt-2026.pdf");
      const banner = await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
      const overview = await ClientEvidenceSvc.read(UK, CASE_ID);
      expect(banner).to.deep.include({ open: 4, added: 1 });
      expect(overview).to.deep.equal(banner);
      expect(banner.suggestions[0]).to.deep.include({ state: "ADDED", documentId });
      files = files.filter(f => f.id !== documentId);
      expect(await ClientEvidenceSvc.read(UK, CASE_ID)).to.deep.include({ open: 5, added: 0 });
    });

    it("recognizes the proof's subject in localized labels and filenames", async () => {
      for (const [label, name] of [
        ["Proof of deposit payment", "tenancy-deposit-receipt.pdf"],
        ["Deposit receipt", "Proof of deposit payment.pdf"],
        ["Resibo ng deposito", "resibo-deposito-2026.jpg"],
        ["보증금 납부 영수증", "보증금_영수증.pdf"],
        ["Tenancy agreement", "Leeds tenancy agreement.pdf"],
      ]) {
        suggestions = gaps([label, "Cleaning invoice"]);
        files = [];
        const documentId = attach(name);
        const state = await ClientEvidenceSvc.read(UK, CASE_ID);
        expect(state!.suggestions[0], label).to.deep.include({ state: "ADDED", documentId });
        expect(state!.open).to.equal(1);
      }
    });

    it("leaves ambiguous files unassigned and gives the client's explicit choice priority", async () => {
      suggestions = gaps(["Deposit receipt", "Holding deposit receipt", "Bank transfer"]);
      attach("holding-deposit-receipt.pdf");
      attach("tenancy-deposit-receipt.pdf", "suggestion-2");
      const state = await ClientEvidenceSvc.read(UK, CASE_ID);
      expect(state!.suggestions.map(s => s.documentId)).to.deep.equal([null, null, "doc-1"]);
    });

    it("does not assign generic receipt filenames to an unspecified payment or reuse a receipt claimed by another gap", async () => {
      suggestions = gaps(["Proof of payment", "Deposit receipt", "Other proof"]);
      attach("receipt.pdf");
      const documentId = attach("deposit-receipt.pdf");
      Object.assign(suggestions[2], { notes: null, filledByDocumentId: documentId });
      const state = await ClientEvidenceSvc.read(UK, CASE_ID);
      expect(state!.suggestions.map(s => s.documentId)).to.deep.equal([null, null]);
    });

    it("identifies an opaque scan from the uploader's document type or a client-confirmed document note", async () => {
      for (const metadata of [
        { documentType: "Deposit receipt" },
        { clientNote: sealDocumentNote("This is my deposit receipt."), clientNoteBy: "CLIENT" },
        { clientNote: sealDocumentNote("A photo of my deposit receipt. It shows the amount I paid."), clientNoteBy: "CLIENT" },
        { clientNote: sealDocumentNote("My deposit receipt."), clientNoteBy: "CLIENT", noteDisposition: "ACCEPTED" },
        { clientNote: sealDocumentNote("보증금 영수증입니다."), clientNoteBy: "CLIENT", noteDisposition: "EDITED" },
      ]) {
        files = [];
        const documentId = attach("IMG_4821.jpg");
        Object.assign(files[0], metadata);
        const state = await ClientEvidenceSvc.read(UK, CASE_ID);
        expect(state!.suggestions[0]).to.deep.include({ state: "ADDED", documentId });
        expect(state!.open).to.equal(4);
      }
    });

    it("ignores incidental mentions, unreviewed or declined notes, and conflicting document identities", async () => {
      for (const metadata of [
        { clientNote: "I asked my landlord for a deposit receipt.", clientNoteBy: "CLIENT" },
        { clientNote: "This is not my deposit receipt.", clientNoteBy: "CLIENT" },
        { clientNote: "Deposit receipt?", clientNoteBy: "CLIENT" },
        { clientNote: "For the deposit receipt.", clientNoteBy: "CLIENT" },
        { clientNote: "Deposit receipt.", clientNoteBy: "AI" },
        { clientNote: "Deposit receipt.", clientNoteBy: "CLIENT", noteDisposition: "DECLINED" },
        { category: "Deposit receipt" },
        { documentType: "Cleaning invoice", clientNote: "My deposit receipt.", clientNoteBy: "CLIENT" },
      ]) {
        files = [];
        attach("IMG_4821.jpg");
        Object.assign(files[0], metadata);
        expect(await ClientEvidenceSvc.read(UK, CASE_ID)).to.deep.include({ open: 5, added: 0 });
      }
    });
  });

  describe("the service", () => {
    let rows: any[];
    let created: any[];
    let prompts: string[];
    let aiReply: unknown;
    let aiFails: boolean;

    beforeEach(() => {
      stash(ClientCaseSvc, ["load"]);
      stash(CaseAreaSvc, ["refsOf"]);
      stash(MissingEvidenceRepo, ["listClientIntake", "createClientIntakeOnce", "setClientDismissed"]);
      stash(IntakeChatRepo, ["listByCase"]);
      stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]);

      rows = [];
      created = [];
      prompts = [];
      aiFails = false;
      aiReply = {
        suggestions: [
          { title: "Payslips", why: "Shows the pay they still owe you.", source: "photos" },
          { title: "Messages from your manager", why: "Shows how you were let go.", source: "email" },
        ],
      };

      (ClientCaseSvc as any).load = async (ws: ClientWorkspace, caseId: string) => {
        if (caseId !== CASE_ID || ws.id !== UK.id) throw Object.assign(new Error("Case not found"), { statusCode: 404 });
        return {
          id: CASE_ID, caseName: "Dismissed", caseAreas: ["EMPLOYMENT"], clientCaseAreas: [], ukJurisdiction: "England and Wales", outsideUk: false,
          jurisdiction: "Leeds", clientSide: null, notes: null, parties: [], documents: [{ name: "contract.pdf" }],
        };
      };
      (CaseAreaSvc as any).refsOf = async (codes: string[]) => codes.map((code) => ({ code, name: "Employment" }));
      (MissingEvidenceRepo as any).listClientIntake = async () => rows;
      (MissingEvidenceRepo as any).createClientIntakeOnce = async (_caseId: string, data: any[]) => {
        created.push(...data);
        if (!rows.length) rows = data.map((d, i) => row({ id: `gap-${i + 1}`, label: d.label, detail: d.detail, suggestedSource: d.suggestedSource }));
        return rows;
      };
      (MissingEvidenceRepo as any).setClientDismissed = async (id: string, _caseId: string, at: Date | null) => {
        const r = rows.find((x) => x.id === id);
        if (!r) return false;
        r.clientDismissedAt = at;
        return true;
      };
      (IntakeChatRepo as any).listByCase = async () => [
        { id: "m1", role: "user", content: STORY },
        { id: "m2", role: "assistant", content: "What was your job, and your pay?" },
        { id: "m3", role: "user", content: "Under £20,000" },
      ];
      (chatWonder as any).getChatWonderSessionId = async () => "s1";
      (chatWonder as any).callChatWonderRest = async (prompt: string) => {
        prompts.push(prompt);
        if (aiFails) throw new Error("Chat Wonder down");
        return { response: JSON.stringify(aiReply) };
      };
    });

    it("suggests once from the story and the answers, saving them as the case's gaps", async () => {
      const state = await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
      expect(prompts).to.have.length(1);
      expect(prompts[0]).to.include("Client: Under £20,000");
      expect(prompts[0]).to.include("Documents already on the case: contract.pdf");
      expect(prompts[0]).to.include("in English only");
      expect(created).to.deep.equal([
        { label: "Payslips", detail: "Shows the pay they still owe you.", suggestedSource: "photos" },
        { label: "Messages from your manager", detail: "Shows how you were let go.", suggestedSource: "email" },
      ]);
      expect(state.suggestions.map((s) => s.title)).to.deep.equal(["Payslips", "Messages from your manager"]);
      expect(state).to.deep.include({ added: 0, open: 2 });

      // Coming back returns the same ones, with no second call.
      await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
      expect(prompts).to.have.length(1);
    });

    it("saves the general suggestions when the reply has too few usable ones", async () => {
      aiReply = { suggestions: [] };
      const state = await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
      expect(state.suggestions.map((s) => s.title)).to.deep.equal(generalSuggestions("en").map((s) => s.title));
    });

    it("saves nothing when the call fails (502), so the next start tries again", async () => {
      aiFails = true;
      expect(await errorOf(ClientEvidenceSvc.start(UK, "user-1", CASE_ID))).to.deep.equal({ status: 502, code: "EVIDENCE_FAILED" });
      expect(created).to.deep.equal([]);
    });

    it("reads without suggesting: null before there are any", async () => {
      expect(await ClientEvidenceSvc.read(UK, CASE_ID)).to.equal(null);
      expect(prompts).to.deep.equal([]);
      rows = [row()];
      expect((await ClientEvidenceSvc.read(UK, CASE_ID))!.suggestions).to.have.length(1);
    });

    it("marks one \"I don't have this\", and takes it back", async () => {
      rows = [row({ id: "gap-1" }), row({ id: "gap-2", label: "Contract" })];
      let state = await ClientEvidenceSvc.setDismissed(UK, CASE_ID, "gap-1", true);
      expect(state.suggestions[0]!.state).to.equal("DISMISSED");
      expect(state.open).to.equal(1);
      state = await ClientEvidenceSvc.setDismissed(UK, CASE_ID, "gap-1", false);
      expect(state.suggestions[0]!.state).to.equal("OPEN");
      expect((await errorOf(ClientEvidenceSvc.setDismissed(UK, CASE_ID, "someone-elses", true)))?.status).to.equal(404);
    });

    it("opens evidence collection in PH and 404s for another client's case", async () => {
      expect((await ClientEvidenceSvc.start({ ...UK, tenantCode: "PH" }, "user-1", CASE_ID)).suggestions).not.to.be.empty;
      expect((await errorOf(ClientEvidenceSvc.read({ ...UK, id: "org-2" }, CASE_ID)))?.status).to.equal(404);
    });
  });

  describe("notes", () => {
    it("asks for a first-person note in the story's language, with what was read and what it fills", () => {
      const prompt = buildNotePrompt({ name: "payslip.jpg", category: "Payslip", content: "Net pay £1,850", fills: "Payslips", story: STORY, language: "ko" });
      expect(prompt).to.include("payslip.jpg (Payslip), added as: Payslips");
      expect(prompt).to.include("Net pay £1,850");
      expect(prompt).to.include("in Korean only");
      expect(prompt).to.include("first person");
    });

    it("takes a short note in the right language, and nothing else", () => {
      expect(parseNoteReply('{"note": "My last payslip, for December 2025."}', "en")).to.equal("My last payslip, for December 2025.");
      expect(parseNoteReply('{"note": "我的工資單。"}', "en")).to.equal(null);
      expect(parseNoteReply(JSON.stringify({ note: "x".repeat(NOTE_MAX_CHARS + 1) }), "en")).to.equal(null);
      expect(parseNoteReply('{"note": ""}', "en")).to.equal(null);
      expect(parseNoteReply("no json", "en")).to.equal(null);
    });

    it("keeps a note that runs long to its whole sentences that fit, rather than dropping it", () => {
      const first = "This is my jeonse lease agreement for the apartment I rented in Mapo-gu, Seoul, from 1 November 2024 to 31 October 2026.";
      const second = "It shows that I paid a total deposit of 150,000,000 won, and that the deposit is due back to me on the day I hand back the property.";
      const third = "It also shows the fixed date stamp from 4 November 2024.";
      const long = `${first} ${second} ${third} ${"It was signed with an agent present. ".repeat(4)}`.trim();
      expect(long.length).to.be.greaterThan(NOTE_MAX_CHARS);
      const kept = parseNoteReply(JSON.stringify({ note: long }), "en");
      expect(kept!.length).to.be.at.most(NOTE_MAX_CHARS);
      expect(kept!.startsWith(`${first} ${second}`)).to.equal(true);
      expect(kept!.endsWith(".")).to.equal(true);
      // Two full sentences of about 260 characters, as Chat Wonder writes them, are kept whole.
      const usual = `${first} ${second}`;
      expect(usual.length).to.be.greaterThan(240);
      expect(parseNoteReply(JSON.stringify({ note: usual }), "en")).to.equal(usual);
    });

    it("says why a note was dropped, for the log", () => {
      expect(readNoteReply("no json", "en")).to.deep.equal({ note: null, why: "no-json" });
      expect(readNoteReply('{"note": ""}', "en")).to.deep.equal({ note: null, why: "empty" });
      expect(readNoteReply('{"note": "我的工資單。"}', "en")).to.deep.equal({ note: null, why: "wrong-language" });
      expect(readNoteReply(JSON.stringify({ note: "x".repeat(NOTE_MAX_CHARS + 1) }), "en")).to.deep.equal({ note: null, why: "too-long" });
    });

    it("asks for a note within the length it keeps", () => {
      const prompt = buildNotePrompt({ name: "lease.pdf", category: null, content: "x", fills: null, story: "s", language: "en" });
      expect(prompt).to.include(`${NOTE_TARGET_CHARS} characters at most`);
      expect(NOTE_TARGET_CHARS).to.be.lessThan(NOTE_MAX_CHARS);
    });

    describe("drafting", () => {
      let suggestions: any[];
      let docs: any[];
      let saved: [string, string | null][];
      let prompts: string[];
      let filled: [string, string][];
      let busy: Set<string>;
      let fails: boolean;

      beforeEach(() => {
        stash(ConsentSvc, ["mayRunAi"]);
        ConsentSvc.mayRunAi = async () => true;
        stash(CaseAccess, ["resolveTenantCode"]);
        CaseAccess.resolveTenantCode = async () => "UK";
        stash(MissingEvidenceRepo, ["listClientIntake", "fillClientIntake"]);
        filled = [];
        (MissingEvidenceRepo as any).fillClientIntake = async (id: string, _caseId: string, documentId: string) => {
          filled.push([id, documentId]);
          return true;
        };
        stash(DocumentNoteRepo, ["listNeedingDraft", "needsDraft", "saveDraft"]);
        (DocumentNoteRepo as any).needsDraft = async () => true;
        stash(AiGenerationLockSvc, ["begin", "finish"]);
        busy = new Set();
        (AiGenerationLockSvc as any).begin = async (id: string) => { if (busy.has(id)) throw new HttpError("busy", 409); busy.add(id); };
        (AiGenerationLockSvc as any).finish = async (id: string) => { busy.delete(id); };
        stash(IntakeChatRepo, ["listByCase"]);
        stash(excerpts, ["buildFactExcerptPack"]);
        stash(chatWonder, ["callChatWonderRest", "getChatWonderSessionId"]);
        suggestions = [row({ id: "gap-1", label: "Payslips", filledByDocumentId: "doc-1" })];
        docs = [
          { id: "doc-1", name: "payslip.jpg", category: "Payslip" },
          { id: "doc-2", name: "blurry.jpg", category: null },
        ];
        saved = [];
        prompts = [];
        fails = false;
        (MissingEvidenceRepo as any).listClientIntake = async () => suggestions;
        (DocumentNoteRepo as any).listNeedingDraft = async () => docs;
        (DocumentNoteRepo as any).saveDraft = async (id: string, note: string | null) => {
          saved.push([id, note]);
          return true;
        };
        (IntakeChatRepo as any).listByCase = async () => [{ id: "m1", role: "user", content: STORY }];
        (excerpts as any).buildFactExcerptPack = async ([doc]: { id: string }[]) => ({ text: doc!.id === "doc-1" ? "Net pay £1,850" : "", chunkIds: [], factCount: 0 });
        (chatWonder as any).getChatWonderSessionId = async () => "s1";
        (chatWonder as any).callChatWonderRest = async (prompt: string) => {
          prompts.push(prompt);
          if (fails) throw new Error("Chat Wonder down");
          return { response: prompt.includes("blurry.jpg") ? '{"note": ""}' : '{"note": "My last payslip, for December 2025."}' };
        };
      });

      it("drafts each newly read document's note, saving an empty one as tried", async () => {
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(1);
        expect(prompts[0]).to.include("added as: Payslips");
        expect(saved).to.deep.equal([
          ["doc-1", "My last payslip, for December 2025."],
          ["doc-2", null],
        ]);
      });

      it("fills the open suggestion the reply says a file is, once, and never a closed one (#930)", async () => {
        suggestions = [
          row({ id: "gap-1", label: "Payslips", filledByDocumentId: "doc-1" }),
          row({ id: "gap-2", label: "GP letter", clientDismissedAt: new Date() }),
          row({ id: "gap-3", label: "Photos of the mould" }),
          row({ id: "gap-5", label: "Bank statement", status: "RESOLVED" }),
          row({ id: "gap-4", label: "Tenancy agreement" }),
        ];
        docs = [{ id: "doc-1", name: "payslip.jpg" }, { id: "doc-2", name: "IMG_1.jpg" }, { id: "doc-3", name: "IMG_2.jpg" }, { id: "doc-4", name: "x.pdf", evidenceSuggestionId: "gap-9" }];
        (chatWonder as any).callChatWonderRest = async (prompt: string) => {
          prompts.push(prompt);
          return { response: '{"note": "Mould on the wall.", "fits": 1}' };
        };
        await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1");
        expect(prompts[0]).to.not.include('"fits"');
        expect(prompts[1]).to.include("1. Photos of the mould\n2. Tenancy agreement").and.not.include("GP letter");
        expect(prompts[2]).to.include("1. Tenancy agreement").and.not.include("Photos of the mould\n");
        expect(prompts[3]).to.not.include('"fits"');
        expect(filled).to.deep.equal([["gap-3", "doc-2"], ["gap-4", "doc-3"]]);
      });

      it("keeps the note, and goes on, when a match can't be saved, and lets every file go (#930)", async () => {
        suggestions = [row({ id: "gap-3", label: "Photos of the mould" })];
        (MissingEvidenceRepo as any).fillClientIntake = async () => { throw new Error("db"); };
        (chatWonder as any).callChatWonderRest = async () => ({ response: '{"note": "Mould on the wall.", "fits": 1}' });
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(2);
        expect(busy.size).to.equal(0);
      });

      it("goes on to the next batch after one failed call, and stops when nothing gets through", async () => {
        stash(ClientCaseSvc, ["load"]);
        stash(MissingEvidenceRepo, ["createClientIntakeOnce"]);
        (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, caseName: "c", caseAreas: [], parties: [], documents: [] });
        stash(CaseAreaSvc, ["refsOf"]);
        (CaseAreaSvc as any).refsOf = async () => [];
        docs = Array.from({ length: 13 }, (_, i) => ({ id: `d${i}`, name: `f${i}.pdf` }));
        (DocumentNoteRepo as any).listNeedingDraft = async () => docs.filter((d) => !saved.some(([id]) => id === d.id)).slice(0, 10);
        const start = async (broken: (prompt: string) => boolean) => {
          suggestions = []; saved.length = 0; prompts.length = 0;
          (MissingEvidenceRepo as any).createClientIntakeOnce = async () => (suggestions = [row({ id: "gap-1", label: "Payslips" })]);
          (chatWonder as any).callChatWonderRest = async (prompt: string) => {
            prompts.push(prompt);
            if (broken(prompt)) throw new Error("down");
            return { response: '{"note": "x"}' };
          };
          await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
          await new Promise((r) => setTimeout(r, 60));
        };
        await start((prompt) => prompt.includes("f0.pdf"));
        expect(saved).to.have.length(12);
        await start((prompt) => prompt.includes(".pdf"));
        expect(saved).to.have.length(0);
        expect(prompts).to.have.length(11);
      });

      it("fills nothing when the reply isn't sure or names no such suggestion", async () => {
        expect(readFits('{"note": "x", "fits": 2}', 2)).to.equal(1);
        expect(readFits('{"note": "x", "fits": "1"}', 2)).to.equal(0);
        for (const reply of ['{"fits": 0}', '{"fits": 3}', '{"fits": 1.5}', '{"fits": null}', '{"note": "x"}', "no json", "{bad}", '{"fits": true}', '{"fits": [2]}']) expect(readFits(reply, 2), reply).to.equal(null);
      });

      it("reads every file already on the case when the suggestions are first written, in batches (#930)", async () => {
        stash(ClientCaseSvc, ["load"]);
        stash(MissingEvidenceRepo, ["createClientIntakeOnce"]);
        stash(CaseAreaSvc, ["refsOf"]);
        (CaseAreaSvc as any).refsOf = async () => [];
        (ClientCaseSvc as any).load = async () => ({ id: CASE_ID, caseName: "c", caseAreas: [], parties: [], documents: [] });
        suggestions = [];
        (MissingEvidenceRepo as any).createClientIntakeOnce = async () => (suggestions = [row({ id: "gap-1", label: "Payslips" })]);
        docs = Array.from({ length: 13 }, (_, i) => ({ id: `d${i}`, name: `f${i}.pdf` }));
        (DocumentNoteRepo as any).listNeedingDraft = async () => docs.filter((d) => !saved.some(([id]) => id === d.id)).slice(0, 10);
        await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
        for (let i = 0; i < 100 && saved.length < 13; i++) await new Promise((r) => setTimeout(r, 5));
        expect(saved).to.have.length(13);
        await ClientEvidenceSvc.start(UK, "user-1", CASE_ID);
        await new Promise((r) => setTimeout(r, 20));
        expect(prompts).to.have.length(14);
      });

      it("asks for a recording's note in the third person (#919)", async () => {
        docs = [{ id: "doc-1", name: "memo", mimeType: "audio/mpeg", category: "Recordings" } as any, { id: "doc-2", name: "lease.pdf", category: null }];
        await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1");
        expect(prompts[0]).to.include("in the third person");
        expect(prompts[1]).to.include("in the first person as the client");
      });

      it("does not send evidence or save a suggestion after consent is withdrawn", async () => {
        ConsentSvc.mayRunAi = async () => false;
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(0);
        expect(prompts).to.have.length(0);
        let checks = 0;
        ConsentSvc.mayRunAi = async () => ++checks === 1;
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(0);
        expect(prompts).to.have.length(1);
        expect(saved).to.deep.equal([]);
      });

      it("drafts nothing on a case that isn't in the evidence step", async () => {
        suggestions = [];
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(0);
        expect(prompts).to.deep.equal([]);
      });

      it("leaves a document to try again when the call fails, and never throws", async () => {
        fails = true;
        expect(await ClientEvidenceSvc.draftNotes(CASE_ID, "user-1")).to.equal(0);
        expect(saved).to.deep.equal([]);
      });
    });

    it("saves the client's own note, and 404s for a document not on the case", async () => {
      const workspace = { ...UK, tenantCode: "KR" as const };
      stash(noteDecisions, ["reviewDocumentNote"]);
      (noteDecisions as any).reviewDocumentNote = async (ws: typeof workspace, caseId: string, id: string, input: { action: string; note: string }) => {
        expect(ws).to.deep.equal(workspace);
        expect(caseId).to.equal(CASE_ID);
        expect(input.action).to.equal("MANUAL");
        if (id !== "doc-1") throw Object.assign(new Error("Document not found"), { statusCode: 404 });
        return { note: input.note.trim() || null };
      };
      expect(await ClientEvidenceSvc.setNote(workspace, CASE_ID, "doc-1", " My contract ")).to.deep.equal({ documentId: "doc-1", note: "My contract", noteBy: "CLIENT" });
      expect((await ClientEvidenceSvc.setNote(workspace, CASE_ID, "doc-1", "")).note).to.equal(null);
      await ClientEvidenceSvc.setNote(workspace, CASE_ID, "other", "note").then(() => { throw Error("expected denial"); }, err => expect(err.statusCode).to.equal(404));
    });

    it("removing a document asks again for the proof it was added for", async () => {
      stash(ClientCaseSvc, ["loadDocument"]);
      stash(DocumentSvc, ["delete"]);
      stash(MissingEvidenceRepo, ["clearFilledByDocument"]);
      stash(ClientRequestRepo, ["findEngagedLawyerForCase"]);
      const calls: unknown[] = [];
      (ClientCaseSvc as any).loadDocument = async () => ({ id: "doc-1", name: "payslip.jpg" });
      (DocumentSvc as any).delete = async (id: string) => void calls.push(["delete", id]);
      (MissingEvidenceRepo as any).clearFilledByDocument = async (caseId: string, id: string) => void calls.push(["clear", caseId, id]);
      (ClientRequestRepo as any).findEngagedLawyerForCase = async () => null;
      await ClientCaseSvc.removeDocument(UK, "user-1", CASE_ID, "doc-1");
      // Only once the document is really gone.
      expect(calls).to.deep.equal([
        ["delete", "doc-1"],
        ["clear", CASE_ID, "doc-1"],
      ]);
    });

    it("Done reads the case once over the new proof", async () => {
      stash(ClientCaseSvc, ["load"]);
      stash(ClientIntakeSvc, ["scheduleAuto"]);
      stash(MissingEvidenceRepo, ["listClientIntake"]);
      (ClientCaseSvc as any).load = async () => ({ id: CASE_ID });
      const reasons: string[] = [];
      (ClientIntakeSvc as any).scheduleAuto = async (_c: string, _u: string, reason: string) => void reasons.push(reason);
      (MissingEvidenceRepo as any).listClientIntake = async () => [row()];
      const state = await ClientEvidenceSvc.done(UK, "user-1", CASE_ID);
      expect(reasons).to.deep.equal(["evidence"]);
      expect(state!.suggestions).to.have.length(1);
    });

    it("puts each document's note beside its name for the intake reading", () => {
      const prompt = buildIntakePrompt({
        caseDetails: { title: "t", caseAreas: [], ukJurisdiction: null, where: null, side: null, notes: null },
        parties: [],
        messages: [],
        documents: [
          { id: "doc-1", name: "payslip.jpg", note: "My last payslip." },
          { id: "doc-2", name: "contract.pdf", note: null },
        ],
        documentExcerpts: "",
        today: "2026-03-05",
      });
      expect(prompt).to.include("D1: payslip.jpg (the client's note: My last payslip.)");
      expect(prompt).to.include("D2: contract.pdf\n");
    });

    it("counts notes in the reading's fingerprint only on a case that has any", async () => {
      const source = (docs: Record<string, unknown>[]) => ({
        id: CASE_ID, caseName: "t", caseAreas: [], ukJurisdiction: null, outsideUk: false, jurisdiction: null, clientSide: null, notes: null,
        lawyerReadiness: null, parties: [], documents: docs,
      });
      const doc = (clientNote?: string | null) => ({ id: "doc-0", name: "x", ragStatus: "READY", ...(clientNote === undefined ? {} : { clientNote }) });
      const withoutNotes = await fingerprintOf(source([doc(null)]) as any, "m1");
      const withNote = await fingerprintOf(source([doc("enc1:a")]) as any, "m1");
      const changedNote = await fingerprintOf(source([doc("enc1:b")]) as any, "m1");
      expect(withNote).to.not.equal(withoutNotes);
      expect(changedNote).to.not.equal(withNote);
      // A case with no notes keeps the fingerprint it had before notes existed.
      expect(withoutNotes).to.equal(await fingerprintOf(source([doc()]) as any, "m1"));
    });
  });

  describe("voice memos", () => {
    it("accepts a webm recording as a media document, to be transcribed", () => {
      expect(ALLOWED_DOCUMENT_EXTENSIONS).to.include("webm");
      expect(MEDIA_DOCUMENT_EXTENSIONS).to.include("webm");
      expect(MEDIA_DOCUMENT_MIME_TYPES).to.include("audio/webm");
    });
  });

  describe("the routes", () => {
    let sensitiveAgreed: boolean;
    const auth = (as: string) => ({ Authorization: `Bearer ${loginToken(as).accessToken}` });

    beforeEach(() => {
      stash(prisma.user as any, ["findUnique"]);
      stash(ClientCaseSvc, ["workspaceFor"]);
      stash(ConsentRepo, ["find"]);
      stash(ClientEvidenceSvc, ["start", "read", "setDismissed"]);
      sensitiveAgreed = true;
      (prisma.user as any).findUnique = async () => ({ role: "USER", name: "Sam Client", username: "sam.1234" });
      (ConsentRepo as any).find = async (_userId: string, purpose: string) => (purpose === "SENSITIVE_INFO" && sensitiveAgreed ? { withdrawnAt: null } : null);
      (ClientCaseSvc as any).workspaceFor = async () => UK;
      (ClientEvidenceSvc as any).start = async () => ({ suggestions: [], added: 0, open: 0 });
      (ClientEvidenceSvc as any).read = async () => null;
      (ClientEvidenceSvc as any).setDismissed = async (_ws: unknown, _c: string, id: string, dismissed: boolean) => ({ id, dismissed });
    });

    it("starts with consent, refuses without it, and reads without needing it", async () => {
      expect((await request(app).post(`/api/client/cases/${CASE_ID}/evidence-suggestions`).set(auth("ev-1"))).status).to.equal(200);
      sensitiveAgreed = false;
      const refused = await request(app).post(`/api/client/cases/${CASE_ID}/evidence-suggestions`).set(auth("ev-2"));
      expect(refused.status).to.equal(403);
      expect(refused.body.code).to.equal("CONSENT_REQUIRED");
      const read = await request(app).get(`/api/client/cases/${CASE_ID}/evidence-suggestions`).set(auth("ev-2"));
      expect(read.status).to.equal(200);
      expect(read.body).to.equal(null);
    });

    it("saves a document note without needing consent, refusing one that's too long", async () => {
      stash(ClientEvidenceSvc, ["setNote"]);
      (ClientEvidenceSvc as any).setNote = async (_ws: unknown, _c: string, documentId: string, note: string) => ({ documentId, note, noteBy: "CLIENT" });
      sensitiveAgreed = false;
      const ok = await request(app).patch(`/api/client/cases/${CASE_ID}/documents/doc-1/note`).set(auth("ev-4")).send({ note: "My contract" });
      expect(ok.status).to.equal(200);
      expect(ok.body).to.deep.equal({ documentId: "doc-1", note: "My contract", noteBy: "CLIENT" });
      expect((await request(app).patch(`/api/client/cases/${CASE_ID}/documents/doc-1/note`).set(auth("ev-4")).send({ note: "x".repeat(501) })).status).to.equal(400);
    });

    it("Done needs consent, since it reads the case again", async () => {
      stash(ClientEvidenceSvc, ["done"]);
      (ClientEvidenceSvc as any).done = async () => null;
      expect((await request(app).post(`/api/client/cases/${CASE_ID}/evidence/done`).set(auth("ev-5"))).status).to.equal(200);
      sensitiveAgreed = false;
      expect((await request(app).post(`/api/client/cases/${CASE_ID}/evidence/done`).set(auth("ev-6"))).body.code).to.equal("CONSENT_REQUIRED");
    });

    it("dismisses with a yes or no, and refuses anything else", async () => {
      const ok = await request(app).patch(`/api/client/cases/${CASE_ID}/evidence-suggestions/gap-1`).set(auth("ev-3")).send({ dismissed: true });
      expect(ok.body).to.deep.equal({ id: "gap-1", dismissed: true });
      expect((await request(app).patch(`/api/client/cases/${CASE_ID}/evidence-suggestions/gap-1`).set(auth("ev-3")).send({})).status).to.equal(400);
    });
  });
});
