/** graphify's usage reports in the signed graph.updated callback: a report with a `usageId` is recorded once
 * however often graphify resends it, a failed write fails the callback so graphify sends it again, and each row
 * carries the tenant graphify names. Older reports without those fields are recorded as before. No live
 * Postgres: prisma, LlmUsageRepo and the socket are monkeypatched, as in the other specs. */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import prisma from "../src/lib/prisma";
import * as socket from "../src/lib/socket";
import LlmUsageRepo from "../src/repositories/llm-usage.repository";
import EngagementAiBudgetSvc from "../src/services/engagement-ai-budget.service";
import GraphifyInternalSvc, { graphifyProvider } from "../src/services/graphify-internal.service";
import { parseGraphifyCallback } from "../src/utils/graphify-callback";
import logger from "../src/utils/logger";

const usage = { model: "gpt-5.6-luna", calls: 2, inputTokens: 1800, outputTokens: 240 };
const body = (extra: object = {}) => JSON.stringify({ type: "graph.updated", caseId: "case-1", documentId: "doc-1", usage, ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("graphify usage callback", () => {
  let restore: () => void;
  let once: any[];
  let plain: any[];
  let seen: Set<string>;
  let owner: { userId: string; organizationId: string } | null;
  let failWrite: boolean;

  beforeEach(() => {
    once = [];
    plain = [];
    seen = new Set();
    owner = { userId: "user-1", organizationId: "org-1" };
    failWrite = false;
    const repo = LlmUsageRepo as any;
    const kase = prisma.case as any;
    const tenant = prisma.tenant as any;
    const saved = {
      create: repo.create, createOnce: repo.createOnce, findCase: kase.findUnique, findTenant: tenant.findUnique,
      emitToUser: socket.emitToUser, info: logger.info, warn: logger.warn, checkThresholds: EngagementAiBudgetSvc.checkThresholds,
    };
    (EngagementAiBudgetSvc as any).checkThresholds = async () => undefined;
    repo.create = async (data: any) => {
      plain.push(data);
      return data;
    };
    repo.createOnce = async (data: any) => {
      if (failWrite) throw new Error("database down");
      once.push(data);
      if (seen.has(data.graphifyUsageId)) return false;
      seen.add(data.graphifyUsageId);
      return true;
    };
    kase.findUnique = async () => owner;
    tenant.findUnique = async ({ where }: { where: { code: string } }) => (where.code === "PH" ? { id: "tenant-ph" } : null);
    (socket as any).emitToUser = () => undefined;
    (logger as any).info = () => undefined;
    (logger as any).warn = () => undefined;
    restore = () => {
      Object.assign(repo, { create: saved.create, createOnce: saved.createOnce });
      kase.findUnique = saved.findCase;
      tenant.findUnique = saved.findTenant;
      (socket as any).emitToUser = saved.emitToUser;
      Object.assign(logger as any, { info: saved.info, warn: saved.warn });
      (EngagementAiBudgetSvc as any).checkThresholds = saved.checkThresholds;
    };
  });

  afterEach(() => restore());

  it("reads usageId and tenantCode, and still reads a body without them", () => {
    expect(parseGraphifyCallback(body({ usageId: "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f", tenantCode: "PH" }))).to.include({
      usageId: "6f1c2b9e-1d2a-4c3b-9e8f-0a1b2c3d4e5f",
      tenantCode: "PH",
    });
    const old = parseGraphifyCallback(body());
    expect(old).to.not.equal(null);
    expect(old!.usageId).to.equal(undefined);
    expect(old!.tenantCode).to.equal(undefined);
    expect(parseGraphifyCallback(body({ usageId: "not an id; DROP" }))).to.equal(null);
  });

  it("records a resent report once", async () => {
    const report = body({ usageId: "report-1", tenantCode: "PH" });
    expect(await GraphifyInternalSvc.graphUpdated(report)).to.equal(true);
    expect(await GraphifyInternalSvc.graphUpdated(report)).to.equal(true);
    expect(await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-2", tenantCode: "PH" }))).to.equal(true);
    expect([...seen]).to.deep.equal(["report-1", "report-2"]);
    expect(plain).to.have.length(0);
    expect(once[0]).to.include({
      graphifyUsageId: "report-1", feature: "graphifyEntities", userId: "user-1", organizationId: "org-1", caseId: "case-1",
      tenantId: "tenant-ph", inputTokens: 1800, outputTokens: 240,
    });
  });

  it("fails the callback when the row can't be written, so graphify sends it again", async () => {
    failWrite = true;
    let error: unknown;
    await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-1", tenantCode: "PH" })).catch((err) => (error = err));
    expect(error).to.be.instanceOf(Error);
    failWrite = false;
    expect(await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-1", tenantCode: "PH" }))).to.equal(true);
    expect([...seen]).to.deep.equal(["report-1"]);
  });

  it("files a deleted case's usage under the tenant graphify names", async () => {
    owner = null;
    await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-1", tenantCode: "PH" }));
    expect(once[0]).to.include({ userId: null, organizationId: null, caseId: null, tenantId: "tenant-ph" });
  });

  it("leaves the tenant to the database for an unknown tenant code", async () => {
    await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-1", tenantCode: "ZZ" }));
    expect(once[0]).to.include({ tenantId: null, organizationId: "org-1" });
  });

  it("records a report from an older graphify as before, without a usage id", async () => {
    expect(await GraphifyInternalSvc.graphUpdated(body())).to.equal(true);
    await tick();
    expect(once).to.have.length(0);
    expect(plain).to.have.length(1);
    expect(plain[0]).to.include({ feature: "graphifyEntities", caseId: "case-1", tenantId: null });
    expect(plain[0].graphifyUsageId).to.equal(undefined);
  });

  it("records OpenAI's calls as OPENAI, at luna's price", async () => {
    await GraphifyInternalSvc.graphUpdated(body({ usageId: "report-1" }));
    expect(once[0]).to.include({ provider: "OPENAI", model: "gpt-5.6-luna" });
    expect(once[0].estimatedCostUsd).to.be.closeTo((1800 * 0.2 + 240 * 1.2) / 1e6, 1e-12);
  });

  it("records the Bedrock backup's calls as BEDROCK, with Haiku 5.5's price", async () => {
    const bedrock = { model: "bedrock/global.anthropic.claude-haiku-5-5", calls: 2, inputTokens: 1800, cachedInputTokens: 800, outputTokens: 240 };
    await GraphifyInternalSvc.graphUpdated(body({ usage: bedrock, usageId: "report-1" }));
    expect(once[0]).to.include({ provider: "BEDROCK", model: "bedrock/global.anthropic.claude-haiku-5-5", via: "direct", feature: "graphifyEntities" });
    expect(once[0].estimatedCostUsd).to.be.closeTo((1000 * 0.1 + 800 * 0.01 + 240 * 0.5) / 1e6, 1e-12);
  });

  it("records an older graphify's bare Claude name as BEDROCK too, priced", async () => {
    await GraphifyInternalSvc.graphUpdated(body({ usage: { ...usage, model: "claude-haiku-5-5", purpose: "clusters" }, usageId: "report-1" }));
    expect(once[0]).to.include({ provider: "BEDROCK", model: "claude-haiku-5-5", feature: "graphifyClusters" });
    expect(once[0].estimatedCostUsd).to.be.closeTo((1800 * 0.1 + 240 * 0.5) / 1e6, 1e-12);
  });
});

describe("graphifyProvider", () => {
  it("names Bedrock for a bedrock/ or bare Claude name, and OpenAI for anything else", () => {
    expect(graphifyProvider("bedrock/global.anthropic.claude-haiku-5-5")).to.equal("BEDROCK");
    expect(graphifyProvider("Bedrock/us.anthropic.claude-haiku-5-5")).to.equal("BEDROCK");
    expect(graphifyProvider("claude-haiku-5-5")).to.equal("BEDROCK");
    expect(graphifyProvider("gpt-5.6-luna")).to.equal("OPENAI");
    expect(graphifyProvider("gpt-5.6-luna-2026-09-01")).to.equal("OPENAI");
  });
});
