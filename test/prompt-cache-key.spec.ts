/** Legal Terminal plan, change 11: every Chat Wonder call about a case carries the same OpenAI
 * prompt-cache key, and wave 1's strategy call starts a moment ahead of the rest so the others
 * can reuse the prompt opening it caches. No live services. */
import { expect } from "chai";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import { createServer, Server } from "node:http";
import { AddressInfo } from "net";
import * as config from "../src/config";
import { callChatWonderRest } from "../src/utils/chatWonder";
import { promptCacheKeyFor } from "../src/utils/chat-wonder-cache-key";
import { runInLlmUsageScope } from "../src/lib/llm-usage-scope";
import CaseRefreshAttempt from "../src/services/case-refresh-attempt";
import AiGenerationJobRepo from "../src/repositories/ai-generation-job.repository";
import * as refreshWrite from "../src/services/case-refresh-write";
import type { RefreshProgress } from "../src/types/case-refresh";
import type { RefreshOperation } from "../src/services/case-refresh-attempt";

describe("promptCacheKeyFor", () => {
  it("keys a call by its case, from the call or the pane's usage scope", () => {
    expect(promptCacheKeyFor("c1")).to.equal("case:c1");
    expect(runInLlmUsageScope({ caseId: "c2" }, () => promptCacheKeyFor())).to.equal("case:c2");
    expect(runInLlmUsageScope({ caseId: "c2" }, () => promptCacheKeyFor("c1"))).to.equal("case:c1");
    expect(promptCacheKeyFor()).to.equal(undefined);
  });
});

describe("Chat Wonder REST payload: prompt_cache_key", () => {
  let http: Server;
  let bodies: any[];
  const original = { CHAT_WONDER_API_URL: config.CHAT_WONDER_API_URL, CHAT_WONDER_API_KEY: config.CHAT_WONDER_API_KEY };

  before(async () => {
    http = createServer(async (request, response) => {
      let data = "";
      for await (const chunk of request) data += chunk;
      bodies.push(JSON.parse(data));
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ response: "ok" }));
    });
    await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
    Object.assign(config, {
      CHAT_WONDER_API_KEY: "local-prompt-cache-fixture",
      CHAT_WONDER_API_URL: `http://127.0.0.1:${(http.address() as AddressInfo).port}`,
    });
  });
  after(async () => {
    Object.assign(config, original);
    await new Promise<void>((resolve) => http.close(() => resolve()));
  });
  beforeEach(() => (bodies = []));

  it("sends the case's key on a pane call and none outside a case", async () => {
    await runInLlmUsageScope({ caseId: "case-9" }, () => callChatWonderRest("evidence-only prompt", "fixture", undefined, "UK"));
    await callChatWonderRest("general question", "fixture", undefined, "UK");
    expect(bodies[0].prompt_cache_key).to.equal("case:case-9");
    expect(bodies[1]).not.to.have.property("prompt_cache_key");
  });
});

describe("CaseRefreshAttempt.wave with a lead step", () => {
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
  const progress = (): RefreshProgress => ({ key: "k", inputKey: "i", mapKey: "m", mode: "full", steps: {} });

  it("starts the lead first and the rest after the head start", async () => {
    const started: Record<string, number> = {};
    const t0 = Date.now();
    const op = (step: "strategy" | "findings" | "missingEvidence", ms: number) =>
      [step, async () => { started[step] = Date.now() - t0; await new Promise((r) => setTimeout(r, ms)); }] as RefreshOperation;
    await new CaseRefreshAttempt("c1", "w1", progress()).wave([op("findings", 5), op("strategy", 200), op("missingEvidence", 5)], { lead: "strategy", leadMs: 60 });
    expect(started.strategy).to.be.below(30);
    expect(started.findings).to.be.at.least(55).and.below(190);
    expect(started.missingEvidence).to.be.at.least(55).and.below(190);
  });

  it("lets the rest go at once when the lead has nothing to do", async () => {
    const started: Record<string, number> = {};
    const t0 = Date.now();
    const p = progress();
    p.steps.strategy = { attempts: 1, outcome: { status: "succeeded" } };
    await new CaseRefreshAttempt("c1", "w1", p).wave([
      ["strategy", async () => { started.strategy = Date.now() - t0; }],
      ["findings", async () => { started.findings = Date.now() - t0; }],
    ], { lead: "strategy", leadMs: 500 });
    expect(started.strategy).to.equal(undefined);
    expect(started.findings).to.be.below(100);
  });
});
