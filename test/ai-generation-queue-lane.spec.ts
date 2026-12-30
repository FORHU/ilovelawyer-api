import { expect } from "chai";
import AiGenerationQueue, { isFullAnalysis } from "../src/queues/ai-generation.queue";

// Legal Terminal plan, change 14: a full case analysis may use all but one of the three slots, so a
// pane's Regenerate never waits behind three of them.
type Item = { job: { kind: string; caseId: string; userId: string }; receiptHandle: string | null };
const Q = AiGenerationQueue as unknown as {
  running: boolean;
  active: number;
  activeFullAnalyses: number;
  memoryWait: Item[];
  runOne: (item: Item) => void;
  pump: () => void;
};

describe("AiGenerationQueue Regenerate lane", () => {
  const saved = { running: Q.running, active: Q.active, full: Q.activeFullAnalyses, wait: Q.memoryWait, runOne: Q.runOne };
  let started: string[];

  beforeEach(() => {
    started = [];
    Q.running = true;
    Q.active = 0;
    Q.activeFullAnalyses = 0;
    Q.memoryWait = [];
    Q.runOne = (item: Item) => {
      Q.active += 1;
      if (isFullAnalysis(item.job as never)) Q.activeFullAnalyses += 1;
      started.push(item.job.kind);
    };
  });

  afterEach(() => {
    Q.running = saved.running;
    Q.active = saved.active;
    Q.activeFullAnalyses = saved.full;
    Q.memoryWait = saved.wait;
    Q.runOne = saved.runOne;
  });

  const item = (kind: string): Item => ({ job: { kind, caseId: "c", userId: "u" }, receiptHandle: null });

  it("counts Refresh analysis and the post-upload analysis as full analyses", () => {
    expect(isFullAnalysis({ kind: "caseRefresh" })).to.equal(true);
    expect(isFullAnalysis({ kind: "casePostExtraction" })).to.equal(true);
    expect(isFullAnalysis({ kind: "legalIssueRegenerate" })).to.equal(false);
    expect(isFullAnalysis({ kind: "redTeam" })).to.equal(false);
  });

  it("keeps the last slot free when three full analyses are waiting", () => {
    Q.memoryWait = [item("caseRefresh"), item("casePostExtraction"), item("caseRefresh")];
    Q.pump();
    expect(started).to.deep.equal(["caseRefresh", "casePostExtraction"]);
    expect(Q.memoryWait.map((i) => i.job.kind)).to.deep.equal(["caseRefresh"]);
  });

  it("starts a pane Regenerate ahead of a full analysis that is waiting for its slots", () => {
    Q.memoryWait = [item("caseRefresh"), item("caseRefresh"), item("caseRefresh"), item("weaknessRegenerate")];
    Q.pump();
    expect(started).to.deep.equal(["caseRefresh", "caseRefresh", "weaknessRegenerate"]);
    expect(Q.memoryWait.map((i) => i.job.kind)).to.deep.equal(["caseRefresh"]);
  });

  it("still runs three pane jobs at once", () => {
    Q.memoryWait = [item("redTeam"), item("witnessExtract"), item("strengthRegenerate"), item("attackRegenerate")];
    Q.pump();
    expect(started).to.deep.equal(["redTeam", "witnessExtract", "strengthRegenerate"]);
  });
});
