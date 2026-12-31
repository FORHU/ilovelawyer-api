/** Each refresh step's last success time, shown as the Legal Terminal pane's "last updated" line
 * (Legal Terminal plan, change 8 follow-up). No live services. */
import { expect } from "chai";
import { describe, it } from "mocha";
import AiGenerationLockSvc from "../src/services/ai-generation-lock.service";
import { prepareRefreshProgress, recordStepRan, refreshCorpus } from "../src/utils/case-refresh-progress";
import type { RefreshProgress } from "../src/types/case-refresh";

const progress = (): RefreshProgress => ({ key: "k", inputKey: "docs-1", mapKey: "map-1", mode: "full", steps: {} });

describe("recordStepRan", () => {
  it("notes the time a step succeeded", () => {
    const p = progress();
    recordStepRan(p, "strategy", { status: "succeeded" }, new Date("2026-12-31T03:00:00Z"));
    expect(p.ranAt).to.deep.equal({ strategy: "2026-12-31T03:00:00.000Z" });
  });

  it("keeps the earlier time when the step is skipped as unchanged or fails", () => {
    const p = { ...progress(), ranAt: { strategy: "2026-12-30T10:00:00.000Z" } };
    recordStepRan(p, "strategy", { status: "skipped", reason: "unchanged" }, new Date("2026-12-31T03:00:00Z"));
    recordStepRan(p, "strategy", { status: "failed", reason: "temporarily_unavailable", retryable: true }, new Date("2026-12-31T03:00:00Z"));
    expect(p.ranAt).to.deep.equal({ strategy: "2026-12-30T10:00:00.000Z" });
  });

  it("is kept when the documents change", () => {
    const saved = { ...progress(), ranAt: { findings: "2026-12-30T10:00:00.000Z" } };
    const next = prepareRefreshProgress(saved, refreshCorpus([{ id: "d2", ragStatus: "READY" }]), null);
    expect(next.ranAt).to.deep.equal({ findings: "2026-12-30T10:00:00.000Z" });
  });
});

describe("AiGenerationLockSvc.serializeStatus", () => {
  const row = (refreshProgress: unknown) => ({
    kind: "caseRefresh", status: "DONE", startedAt: new Date(), finishedAt: new Date(), error: null,
    refreshProgress, refreshWorkerId: "w1", refreshOutcome: null,
  }) as any;

  it("gives each step's last success time and keeps the rest of the progress internal", () => {
    const out = AiGenerationLockSvc.serializeStatus(row({ ...progress(), inputs: { strategy: "secret" }, ranAt: { strategy: "2026-12-30T10:00:00.000Z" } })) as any;
    expect(out.stepRanAt).to.deep.equal({ strategy: "2026-12-30T10:00:00.000Z" });
    expect(out).to.not.have.property("refreshProgress");
    expect(out).to.not.have.property("refreshWorkerId");
  });

  it("adds nothing when no step has a time yet", () => {
    expect(AiGenerationLockSvc.serializeStatus(row(progress()))).to.not.have.property("stepRanAt");
    expect(AiGenerationLockSvc.serializeStatus(row(null))).to.not.have.property("stepRanAt");
  });
});
