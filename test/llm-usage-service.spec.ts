/** LlmUsageSvc.record (#401, epic #399) — how a row is filled in, that recording never throws or
 * waits on the write, the token estimator and the price table. No live Postgres: LlmUsageRepo is
 * monkeypatched on its CommonJS module object, same idiom as test/security-audit-service.spec.ts.
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import LlmUsageSvc from "../src/services/llm-usage.service";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import { runWithRequestContext, RequestContext } from "../src/lib/request-context";
import { runInLlmUsageScope } from "../src/lib/llm-usage-scope";
import { estimateTokens } from "../src/utils/token-estimate";
import { estimateCostUsd, LLM_PRICES, ModelPrice } from "../src/constants/llm-pricing.constants";
import logger from "../src/utils/logger";

function stash<T extends object>(target: T, keys: (keyof T)[]) {
  const saved = keys.map((k) => [k, target[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

function context(userId: string | null, organizationId: string | null): RequestContext {
  return { requestId: "req-1", ip: null, userAgent: null, userId: () => userId, organizationId: () => organizationId, tenantCode: () => null };
}

const base = { provider: "OPENAI", feature: "chat", source: "ESTIMATED", inputTokens: 100, outputTokens: 20 } as const;

describe("LlmUsageSvc.record", () => {
  let restore: (() => void)[];
  let rows: any[];
  let warnings: unknown[][];

  beforeEach(() => {
    rows = [];
    warnings = [];
    restore = [stash(LlmUsageRepo as any, ["create"]), stash(logger as any, ["warn"])];
    (LlmUsageRepo as any).create = async (data: object) => {
      rows.push(data);
      return data;
    };
    (logger as any).warn = (...args: unknown[]) => warnings.push(args);
  });

  afterEach(() => restore.forEach((fn) => fn()));

  it("writes the row it was given, with the total and defaults filled in", () => {
    LlmUsageSvc.record({ ...base, via: "chat-wonder", caseId: "case-1", durationMs: 1234 });
    expect(rows).to.have.length(1);
    expect(rows[0]).to.include({
      provider: "OPENAI",
      via: "chat-wonder",
      model: null,
      feature: "chat",
      source: "ESTIMATED",
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: null,
      totalTokens: 120,
      passCount: null,
      estimatedCostUsd: null,
      userId: null,
      organizationId: null,
      caseId: "case-1",
      consultationId: null,
      durationMs: 1234,
      success: true,
    });
  });

  it("does not add cached tokens to the total — they are part of the input", () => {
    LlmUsageSvc.record({ ...base, source: "REPORTED", cachedInputTokens: 60, passCount: 4 });
    expect(rows[0]).to.include({ cachedInputTokens: 60, totalTokens: 120, passCount: 4 });
  });

  it("fills userId and organizationId from the request context", () => {
    runWithRequestContext(context("user-1", "org-1"), () => LlmUsageSvc.record(base));
    expect(rows[0]).to.include({ userId: "user-1", organizationId: "org-1" });
  });

  it("lets an explicit id, or an explicit null, override the request context", () => {
    runWithRequestContext(context("user-1", "org-1"), () => {
      LlmUsageSvc.record({ ...base, userId: "user-2", organizationId: null });
    });
    expect(rows[0]).to.include({ userId: "user-2", organizationId: null });
  });

  it("writes the cost of a priced model, and null for one nobody has priced", () => {
    LlmUsageSvc.record({ ...base, source: "REPORTED", model: "gpt-5.6-luna", inputTokens: 1_000_000, outputTokens: 1_000_000 });
    LlmUsageSvc.record({ ...base, source: "REPORTED", model: "some-new-model", inputTokens: 1_000_000, outputTokens: 1_000_000 });
    expect(rows[0].estimatedCostUsd).to.be.closeTo(1.4, 1e-9);
    expect(rows[1].estimatedCostUsd).to.equal(null);
  });

  it("records a failed call", () => {
    LlmUsageSvc.record({ ...base, success: false, inputTokens: 0, outputTokens: 0 });
    expect(rows[0]).to.include({ success: false, totalTokens: 0 });
  });

  it("does not throw, and logs, when the write is rejected", async () => {
    (LlmUsageRepo as any).create = () => Promise.reject(new Error("db down"));
    expect(() => LlmUsageSvc.record(base)).to.not.throw();
    await new Promise((resolve) => setImmediate(resolve));
    expect(warnings).to.have.length(1);
    expect(String(warnings[0][0])).to.contain("failed to write");
  });

  it("does not throw, and logs, when the repo throws synchronously", () => {
    (LlmUsageRepo as any).create = () => {
      throw new Error("boom");
    };
    expect(() => LlmUsageSvc.record(base)).to.not.throw();
    expect(warnings).to.have.length(1);
  });

  it("does not throw on an entry it cannot read", () => {
    expect(() => LlmUsageSvc.record(undefined as any)).to.not.throw();
    expect(rows).to.have.length(0);
    expect(warnings).to.have.length(1);
  });

  it("returns before the write finishes", () => {
    let finished = false;
    (LlmUsageRepo as any).create = () => new Promise((resolve) => setTimeout(() => ((finished = true), resolve(undefined)), 20));
    LlmUsageSvc.record(base);
    expect(finished).to.equal(false);
  });
});

describe("LlmUsageSvc attribution scope", () => {
  let restore: (() => void)[];
  let rows: any[];
  let owners: Record<string, { userId: string | null; organizationId: string | null }>;

  beforeEach(() => {
    rows = [];
    owners = { "case-1": { userId: "owner-1", organizationId: "org-1" } };
    restore = [stash(LlmUsageRepo as any, ["create", "findCaseOwner", "findDocumentOwner"]), stash(logger as any, ["warn"])];
    (LlmUsageRepo as any).create = async (data: object) => {
      rows.push(data);
      return data;
    };
    (LlmUsageRepo as any).findCaseOwner = async (id: string) => owners[id] ?? null;
    (LlmUsageRepo as any).findDocumentOwner = async () => ({ userId: "doc-user", organizationId: "doc-org", caseId: "doc-case", consultationId: "doc-consultation" });
    (logger as any).warn = () => {};
  });

  afterEach(() => restore.forEach((fn) => fn()));

  it("attributes a row written under a case scope to the case owner, with no ids on the call", async () => {
    await LlmUsageSvc.runInCaseScope("case-1", async () => LlmUsageSvc.record(base));
    expect(rows[0]).to.include({ userId: "owner-1", organizationId: "org-1", caseId: "case-1" });
  });

  it("reaches a row written deep in an async chain, as a Jev or embedding call would", async () => {
    await LlmUsageSvc.runInCaseScope("case-1", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      await Promise.all([1, 2].map(async () => LlmUsageSvc.record({ ...base, feature: "jev:strength" })));
    });
    expect(rows).to.have.length(2);
    expect(rows.every((r) => r.organizationId === "org-1" && r.userId === "owner-1")).to.equal(true);
  });

  it("lets the signed-in requester win over the case owner for the user, and keeps the case organization", async () => {
    const ctx = { requestId: "r", ip: null, userAgent: null, userId: () => "requester", organizationId: () => null, tenantCode: () => null } as RequestContext;
    await runWithRequestContext(ctx, () => LlmUsageSvc.runInCaseScope("case-1", async () => LlmUsageSvc.record(base)));
    expect(rows[0]).to.include({ userId: "requester", organizationId: "org-1" });
  });

  it("lets an id on the call win over the scope", async () => {
    await LlmUsageSvc.runInCaseScope("case-1", async () => LlmUsageSvc.record({ ...base, userId: "explicit", organizationId: null, caseId: "other" }));
    expect(rows[0]).to.include({ userId: "explicit", organizationId: null, caseId: "other" });
  });

  it("runs the work unscoped, once, when the id is not a case", async () => {
    let ran = 0;
    await LlmUsageSvc.runInCaseScope("a-law-id", async () => {
      ran++;
      LlmUsageSvc.record(base);
    });
    expect(ran).to.equal(1);
    expect(rows[0]).to.include({ userId: null, organizationId: null, caseId: null });
  });

  it("runs the work, once, and still returns its result and its error, when the owner lookup fails", async () => {
    (LlmUsageRepo as any).findCaseOwner = async () => {
      throw new Error("db down");
    };
    expect(await LlmUsageSvc.runInCaseScope("case-1", async () => "result")).to.equal("result");
    let thrown: unknown;
    try {
      await LlmUsageSvc.runInCaseScope("case-1", async () => {
        throw new Error("the work failed");
      });
    } catch (err) {
      thrown = err;
    }
    expect((thrown as Error).message).to.equal("the work failed");
  });

  it("attributes a document's extraction to the document's own user, organization and case", async () => {
    await LlmUsageSvc.runInDocumentScope("doc-1", async () => LlmUsageSvc.record(base));
    expect(rows[0]).to.include({ userId: "doc-user", organizationId: "doc-org", caseId: "doc-case", consultationId: "doc-consultation" });
  });

  it("keeps the outer scope's values when an inner scope leaves them out", () => {
    runInLlmUsageScope({ userId: "u", organizationId: "o" }, () => runInLlmUsageScope({ caseId: "c" }, () => LlmUsageSvc.record(base)));
    expect(rows[0]).to.include({ userId: "u", organizationId: "o", caseId: "c" });
  });

  it("does not leak a scope past the work it wrapped", async () => {
    await LlmUsageSvc.runInCaseScope("case-1", async () => {});
    LlmUsageSvc.record(base);
    expect(rows[0]).to.include({ userId: null, organizationId: null });
  });
});

describe("estimateTokens", () => {
  it("is characters / 4, rounded up", () => {
    expect(estimateTokens("abcd")).to.equal(1);
    expect(estimateTokens("abcde")).to.equal(2);
    expect(estimateTokens("x".repeat(400))).to.equal(100);
  });

  it("is 0 for empty, null and undefined", () => {
    expect(estimateTokens("")).to.equal(0);
    expect(estimateTokens(null)).to.equal(0);
    expect(estimateTokens(undefined)).to.equal(0);
  });
});

describe("estimateCostUsd", () => {
  const prices: Record<string, ModelPrice> = {
    "model-a": { input: 2, cachedInput: 0.5, output: 8 },
    "model-b": { input: 1, output: 4 },
  };

  it("is null for an unknown or missing model, never 0", () => {
    expect(estimateCostUsd("nope", { inputTokens: 1000, outputTokens: 1000 }, prices)).to.equal(null);
    expect(estimateCostUsd(null, { inputTokens: 1000, outputTokens: 1000 }, prices)).to.equal(null);
    expect(estimateCostUsd(undefined, { inputTokens: 1000, outputTokens: 1000 }, prices)).to.equal(null);
  });

  it("prices input and output per million tokens", () => {
    expect(estimateCostUsd("model-b", { inputTokens: 1_000_000, outputTokens: 500_000 }, prices)).to.equal(3);
  });

  it("bills cached input at the cached rate and the rest at the input rate", () => {
    // 400k uncached at 2 + 600k cached at 0.5 + 100k output at 8 = 0.8 + 0.3 + 0.8
    const cost = estimateCostUsd("model-a", { inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 100_000 }, prices);
    expect(cost).to.be.closeTo(1.9, 1e-9);
  });

  it("bills cached input at the input rate when the model has no cached price", () => {
    const cost = estimateCostUsd("model-b", { inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 0 }, prices);
    expect(cost).to.equal(1);
  });

  it("never bills more cached tokens than there are input tokens", () => {
    const cost = estimateCostUsd("model-a", { inputTokens: 1_000_000, cachedInputTokens: 5_000_000, outputTokens: 0 }, prices);
    expect(cost).to.equal(0.5);
  });

  describe("the shipped price table", () => {
    it("prices gpt-5.6-terra at $2 in / $0.20 cached / $12 out per million", () => {
      // 400k uncached at 2 + 600k cached at 0.2 + 100k output at 12 = 0.8 + 0.12 + 1.2
      expect(estimateCostUsd("gpt-5.6-terra", { inputTokens: 1_000_000, cachedInputTokens: 600_000, outputTokens: 100_000 })).to.be.closeTo(2.12, 1e-9);
    });

    it("prices gpt-5.6-luna at $0.20 in / $1.20 out per million", () => {
      expect(estimateCostUsd("gpt-5.6-luna", { inputTokens: 1_000_000, outputTokens: 1_000_000 })).to.be.closeTo(1.4, 1e-9);
    });

    it("prices a dated snapshot of a known model like the model itself, whatever the case", () => {
      const tokens = { inputTokens: 1_000_000, outputTokens: 0 };
      expect(estimateCostUsd("gpt-5.6-luna-2026-09-01", tokens)).to.equal(estimateCostUsd("gpt-5.6-luna", tokens));
      expect(estimateCostUsd("GPT-5.6-Luna", tokens)).to.equal(estimateCostUsd("gpt-5.6-luna", tokens));
    });

    it("prices every Jev model version at $0.042 per million input, output free", () => {
      expect(estimateCostUsd("jev-1", { inputTokens: 1_000_000, outputTokens: 5_000 })).to.be.closeTo(0.042, 1e-12);
      expect(estimateCostUsd("Jev 1.13".replace(" ", "-"), { inputTokens: 1_000_000, outputTokens: 0 })).to.be.closeTo(0.042, 1e-12);
    });

    it("prices gpt-4o, gpt-4o-mini and the embedding model from OpenAI's model pages", () => {
      expect(estimateCostUsd("gpt-4o", { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 })).to.be.closeTo(0.6 * 2.5 + 0.4 * 1.25 + 0.1 * 10, 1e-9);
      expect(estimateCostUsd("gpt-4o-mini", { inputTokens: 1_000_000, cachedInputTokens: 1_000_000, outputTokens: 1_000_000 })).to.be.closeTo(0.075 + 0.6, 1e-9);
      expect(estimateCostUsd("text-embedding-3-small", { inputTokens: 1_000_000, outputTokens: 0 })).to.be.closeTo(0.02, 1e-12);
    });

    it("prices Chat Wonder's Bedrock backup at Bedrock's Global rate, which is OpenAI's own", () => {
      const tokens = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
      // AWS's model card: $8 in / $0.40 cached / $40 out.
      expect(estimateCostUsd("bedrock/global.openai.gpt-6.2-astra", tokens)).to.be.closeTo(0.6 * 8 + 0.4 * 0.4 + 0.1 * 40, 1e-9);
      expect(estimateCostUsd("bedrock/global.openai.gpt-6.3-astra", tokens)).to.be.closeTo(0.6 * 8 + 0.4 * 0.4 + 0.1 * 40, 1e-9);
      // Same as OpenAI for a model both price.
      for (const model of ["gpt-5.6-terra", "gpt-6-luna", "gpt-6-sol", "gpt-6-astra"]) {
        expect(estimateCostUsd(`bedrock/global.openai.${model}`, tokens), model).to.be.closeTo(estimateCostUsd(model, tokens)!, 1e-9);
      }
      // Bedrock lists a cached rate for gpt-5.6-luna that the OpenAI line lacks.
      expect(estimateCostUsd("bedrock/global.openai.gpt-5.6-luna", tokens)).to.be.closeTo(0.6 * 0.2 + 0.4 * 0.02 + 0.1 * 1.2, 1e-9);
    });

    it("prices a Bedrock model with no line of its own at OpenAI's rate for it, and leaves it null when that has none", () => {
      const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
      expect(estimateCostUsd("bedrock/global.openai.gpt-6.1-terra", tokens)).to.be.closeTo(estimateCostUsd("gpt-6.1-terra", tokens)!, 1e-9);
      expect(estimateCostUsd("bedrock/global.openai.gpt-5.6-sol", tokens)).to.be.closeTo(estimateCostUsd("gpt-5.6-sol", tokens)!, 1e-9);
      expect(estimateCostUsd("bedrock/global.openai.gpt-6.2-sol", tokens)).to.equal(null);
      expect(estimateCostUsd("bedrock/global.openai.some-new-model", tokens)).to.equal(null);
    });

    it("adds Bedrock's 10% to a geographic or in-Region call, and leaves GovCloud null", () => {
      const tokens = { inputTokens: 1_000_000, outputTokens: 1_000_000 };
      expect(estimateCostUsd("bedrock/us.openai.gpt-6.2-astra", tokens)).to.be.closeTo(8.8 + 44, 1e-9);
      expect(estimateCostUsd("bedrock/openai.gpt-6.2-astra", tokens)).to.be.closeTo(8.8 + 44, 1e-9);
      expect(estimateCostUsd("bedrock/in.openai.gpt-5.6-terra", tokens)).to.be.closeTo(2.2 + 13.2, 1e-9);
      expect(estimateCostUsd("bedrock/us-gov.openai.gpt-5.6-terra", tokens)).to.equal(null);
    });

    it("prices graphify's Bedrock backup (Claude Haiku 5.5) at Anthropic's list, with 10% on a geographic profile", () => {
      const tokens = { inputTokens: 1_000_000, cachedInputTokens: 400_000, outputTokens: 100_000 };
      const global = 0.6 * 0.1 + 0.4 * 0.01 + 0.1 * 0.5;
      expect(estimateCostUsd("bedrock/global.anthropic.claude-haiku-5-5", tokens)).to.be.closeTo(global, 1e-9);
      // graphify versions that report the bare name.
      expect(estimateCostUsd("claude-haiku-5-5", tokens)).to.be.closeTo(global, 1e-9);
      expect(estimateCostUsd("bedrock/us.anthropic.claude-haiku-5-5", tokens)).to.be.closeTo(global * 1.1, 1e-9);
      expect(estimateCostUsd("bedrock/global.anthropic.claude-haiku-5-5:0", tokens)).to.be.closeTo(global, 1e-9);
      expect(estimateCostUsd("bedrock/us-gov.anthropic.claude-haiku-5-5", tokens)).to.equal(null);
      expect(estimateCostUsd("bedrock/global.anthropic.claude-some-new-model", tokens)).to.equal(null);
    });

    it("still gives a model nobody has priced a null cost, not zero", () => {
      for (const model of ["gpt-5.6-lunar", "gpt-4o-audio-preview", "some-new-model"]) {
        expect(estimateCostUsd(model, { inputTokens: 1000, outputTokens: 1000 }), model).to.equal(null);
      }
    });
  });

  it("ships with no unverified prices: every price in the table is complete", () => {
    for (const [model, price] of Object.entries(LLM_PRICES)) {
      expect(price.input, model).to.be.a("number");
      expect(price.output, model).to.be.a("number");
    }
  });
});
