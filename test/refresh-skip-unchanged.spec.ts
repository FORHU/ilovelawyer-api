/** Legal Terminal plan, change 8: each refresh step is keyed by what it reads, and a step whose
 * key matches the one it last finished with is skipped as unchanged. No live services. */
import { expect } from "chai";
import { afterEach, beforeEach, describe, it } from "mocha";
import CaseRefreshAttempt, { RefreshOperation } from "../src/services/case-refresh-attempt";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import * as refreshWrite from "../src/services/case-refresh-write";
import { prepareRefreshProgress, refreshCorpus, refreshStepKey, RefreshStepContext } from "../src/utils/case-refresh-progress";
import type { RefreshProgress, RefreshStep } from "../src/types/case-refresh";

const context: RefreshStepContext = { inputKey: "docs-1", mapKey: "map-1", caseKey: '["UK","ENGLAND_AND_WALES",null]', editsKey: "edits-1" };
const progress = (): RefreshProgress => ({ key: "k", inputKey: "docs-1", mapKey: "map-1", mode: "full", steps: {} });

describe("refreshStepKey", () => {
  it("changes with the documents, the case settings and, for a pane reader, the edits", () => {
    const p = progress();
    const strategy = refreshStepKey("strategy", context, p);
    expect(refreshStepKey("strategy", { ...context, inputKey: "docs-2" }, p)).to.not.equal(strategy);
    expect(refreshStepKey("strategy", { ...context, caseKey: '["UK","SCOTLAND",null]' }, p)).to.not.equal(strategy);
    // Strategy reads only the documents: the lawyer's edits elsewhere don't rerun it.
    expect(refreshStepKey("strategy", { ...context, editsKey: "edits-2" }, p)).to.equal(strategy);
    const theory = refreshStepKey("theory", context, p);
    expect(refreshStepKey("theory", { ...context, editsKey: "edits-2" }, p)).to.not.equal(theory);
  });

  it("changes when a step it reads ran again", () => {
    const p = progress();
    const before = refreshStepKey("theory", context, p);
    p.runs = { findings: "run-2" };
    expect(refreshStepKey("theory", context, p)).to.not.equal(before);
    p.runs = { findings: "run-2", strategy: "run-9" };
    expect(refreshStepKey("theory", context, p), "theory doesn't read the strategy").to.equal(refreshStepKey("theory", context, { ...p, runs: { findings: "run-2" } }));
  });

  it("keeps the keys when the documents change, so the next refresh can compare", () => {
    const saved = { ...progress(), inputs: { strategy: "a" }, runs: { strategy: "r" } };
    const next = prepareRefreshProgress(saved, refreshCorpus([{ id: "d2", ragStatus: "READY" }]), null);
    expect(next.inputs).to.deep.equal({ strategy: "a" });
    expect(next.runs).to.deep.equal({ strategy: "r" });
  });
});

describe("CaseRefreshAttempt with step keys", () => {
  const restores: [object, string, unknown][] = [];
  const patch = (target: object, key: string, value: unknown) => {
    restores.push([target, key, (target as any)[key]]);
    (target as any)[key] = value;
  };
  beforeEach(() => {
    patch(AiGenerationJobRepo, "saveRefreshProgress", async () => true);
    patch(refreshWrite, "assertCaseRefreshCurrent", async () => undefined);
  });
  afterEach(() => {
    while (restores.length) {
      const [target, key, value] = restores.pop()!;
      (target as any)[key] = value;
    }
  });

  async function refresh(p: RefreshProgress, ctx: RefreshStepContext, skipUnchanged = true) {
    const ran: RefreshStep[] = [];
    const op = (step: RefreshStep): RefreshOperation => [step, async () => void ran.push(step)];
    const attempt = new CaseRefreshAttempt("c1", "w1", p, { keyFor: (step) => refreshStepKey(step, ctx, p), skipUnchanged });
    await attempt.wave([op("findings"), op("strategy")]);
    await attempt.wave([op("theory")]);
    return { ran, steps: attempt.result().outcome.steps };
  }
  const again = (p: RefreshProgress): RefreshProgress => ({ ...p, steps: {} });

  it("runs every step the first time and none when nothing changed", async () => {
    const p = progress();
    expect((await refresh(p, context)).ran).to.deep.equal(["findings", "strategy", "theory"]);
    const second = await refresh(again(p), context);
    expect(second.ran).to.deep.equal([]);
    expect(second.steps.theory).to.deep.equal({ status: "skipped", reason: "unchanged" });
  });

  it("reruns only the panes that read an edited one", async () => {
    const p = progress();
    await refresh(p, context);
    expect((await refresh(again(p), { ...context, editsKey: "edits-2" })).ran).to.deep.equal(["theory"]);
  });

  it("reruns a step that reads one that ran again", async () => {
    const p = progress();
    await refresh(p, context);
    delete p.inputs!.findings; // findings must run again, say after a failure
    expect((await refresh(again(p), context)).ran).to.deep.equal(["findings", "theory"]);
  });

  it("reruns every step on a full refresh", async () => {
    const p = progress();
    await refresh(p, context);
    expect((await refresh(again(p), context, false)).ran).to.deep.equal(["findings", "strategy", "theory"]);
  });

  it("does not keep the key of a step that failed", async () => {
    const p = progress();
    const attempt = new CaseRefreshAttempt("c1", "w1", p, { keyFor: (step) => refreshStepKey(step, context, p), skipUnchanged: true });
    await attempt.wave([["findings", async () => { throw new Error("Chat Wonder connection error"); }]]);
    expect(p.inputs?.findings).to.equal(undefined);
  });
});
