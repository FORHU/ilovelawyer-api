/** The case card's preparation progress (caseProgress) and how the case list fills it in. No live
 * Postgres: repositories are monkeypatched on their module objects, as in client-case.spec.ts. */
import { expect } from "chai";
import { describe, it, afterEach } from "mocha";
import { caseProgress, type ProgressFacts } from "../src/utils/client-case-progress";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import CaseTimelineRepo from "../src/repositories/case-timeline.repository";
import CaseQuestionsRepo from "../src/repositories/case-questions.repository";
import MissingEvidenceRepo from "../src/repositories/missing-evidence.repository";
import CaseAreaSvc from "../src/services/case-area.service";
import type { QuestionPlan } from "../src/utils/client-questions-plan";

const empty: ProgressFacts = {
  notes: null,
  areaCount: 0,
  place: null,
  documentCount: 0,
  eventCount: 0,
  questions: null,
  topMissingEvidence: null,
};

function plan(...statuses: ("OPEN" | "ANSWERED" | "SKIPPED")[]): QuestionPlan {
  return { version: 1, dropped: [], questions: statuses.map((status, i) => ({ id: `d${i}`, detail: `d${i}`, status, answer: null, followUps: {} })) } as unknown as QuestionPlan;
}

describe("Client case progress", () => {
  it("counts nothing done on an empty case, and points at the story first", () => {
    const p = caseProgress(empty);
    expect(p).to.deep.include({ done: 0, total: 5, events: 0, documents: 0, questionsLeft: 0 });
    expect(p.next).to.deep.equal({ kind: "step", step: "story" });
  });

  it("marks each step from what the case holds", () => {
    const p = caseProgress({ ...empty, notes: "Landlord kept my deposit", areaCount: 1, place: "Gangnam-gu, Seoul", documentCount: 2, eventCount: 3 });
    expect(p.steps).to.deep.equal({ story: true, area: true, place: true, proof: true, questions: false });
    expect(p).to.deep.include({ done: 4, events: 3, documents: 2 });
    expect(p.next).to.deep.equal({ kind: "step", step: "questions" });
  });

  it("doesn't count blank notes or a blank place", () => {
    const p = caseProgress({ ...empty, notes: "  ", place: " " });
    expect(p.steps.story).to.equal(false);
    expect(p.steps.place).to.equal(false);
  });

  it("puts missing proof first, by name, ahead of any unfinished step", () => {
    const p = caseProgress({ ...empty, topMissingEvidence: "Your tenancy agreement" });
    expect(p.next).to.deep.equal({ kind: "evidence", label: "Your tenancy agreement" });
  });

  it("counts open questions, and finishes the step only when none are left", () => {
    const open = caseProgress({ ...empty, questions: { status: "OPEN", plan: plan("ANSWERED", "OPEN", "SKIPPED", "OPEN") } });
    expect(open.questionsLeft).to.equal(2);
    expect(open.steps.questions).to.equal(false);

    const done = caseProgress({ ...empty, questions: { status: "DONE", plan: plan("ANSWERED", "SKIPPED") } });
    expect(done.questionsLeft).to.equal(0);
    expect(done.steps.questions).to.equal(true);
  });

  it("doesn't count a list still being written as done", () => {
    const p = caseProgress({ ...empty, questions: { status: "PLANNING", plan: null } });
    expect(p.steps.questions).to.equal(false);
    expect(p.questionsLeft).to.equal(0);
  });

  it("has nothing next once every step is done and no proof is missing", () => {
    const p = caseProgress({ notes: "x", areaCount: 1, place: "Leeds", documentCount: 1, eventCount: 0, questions: { status: "DONE", plan: plan() }, topMissingEvidence: null });
    expect(p.done).to.equal(5);
    expect(p.next).to.equal(null);
  });

  describe("in the case list", () => {
    const saved = {
      list: ClientCaseRepo.list,
      labeller: CaseAreaSvc.labeller,
      clientPicks: CaseAreaSvc.clientPicks,
      countByCase: CaseTimelineRepo.countByCase,
      findMany: CaseQuestionsRepo.findMany,
      topOpenForClient: MissingEvidenceRepo.topOpenForClient,
    };
    afterEach(() => {
      (ClientCaseRepo as any).list = saved.list;
      (CaseAreaSvc as any).labeller = saved.labeller;
      (CaseAreaSvc as any).clientPicks = saved.clientPicks;
      (CaseTimelineRepo as any).countByCase = saved.countByCase;
      (CaseQuestionsRepo as any).findMany = saved.findMany;
      (MissingEvidenceRepo as any).topOpenForClient = saved.topOpenForClient;
    });

    it("gives each case its own progress, from one query per kind of fact", async () => {
      const row = (id: string, notes: string | null, docs: number) => ({
        id,
        caseName: id,
        caseAreas: [],
        clientCaseAreas: ["HOUSING"],
        ukJurisdiction: null,
        outsideUk: true,
        jurisdiction: "Seoul",
        notes,
        clientSide: null,
        parties: [],
        documents: Array.from({ length: docs }, (_, i) => ({ id: `${id}-doc${i}`, name: "a.pdf", category: null, documentType: null, failureReason: null, evidenceSuggestionId: null, evidenceSource: null, ragStatus: "READY", fileSize: 1, createdAt: new Date() })),
        consultations: [],
        clientCredits: 50,
        createdAt: new Date(),
        updatedAt: new Date(),
      });
      (ClientCaseRepo as any).list = async () => [row("a", "Deposit kept", 1), row("b", null, 0)];
      (CaseAreaSvc as any).labeller = async () => (codes: string[]) => codes.map((code) => ({ code, name: code }));
      (CaseAreaSvc as any).clientPicks = () => ["HOUSING"];
      const asked: string[][] = [];
      (CaseTimelineRepo as any).countByCase = async (ids: string[]) => (asked.push(ids), new Map([["a", 2]]));
      (CaseQuestionsRepo as any).findMany = async (ids: string[]) => (asked.push(ids), new Map([["a", { caseId: "a", status: "OPEN", total: 2, plan: plan("ANSWERED", "OPEN"), updatedAt: new Date() }]]));
      (MissingEvidenceRepo as any).topOpenForClient = async (ids: string[]) => (asked.push(ids), new Map([["a", "Your tenancy agreement"]]));

      const workspace = { id: "org-personal", tenantCode: "KR" } as unknown as ClientWorkspace;
      const [a, b] = await ClientCaseSvc.list(workspace);

      expect(asked).to.deep.equal([["a", "b"], ["a", "b"], ["a", "b"]]);
      expect(a.progress).to.deep.include({ done: 4, events: 2, documents: 1, questionsLeft: 1 });
      expect(a.progress.next).to.deep.equal({ kind: "evidence", label: "Your tenancy agreement" });
      expect(b.progress).to.deep.include({ done: 2, events: 0, documents: 0, questionsLeft: 0 });
      expect(b.progress.next).to.deep.equal({ kind: "step", step: "story" });
    });
  });
});
