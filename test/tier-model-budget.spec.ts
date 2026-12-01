import { randomUUID } from "crypto";
import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import TierModelBudgetSvc from "../src/services/tier-model-budget.service";
import AccountLimitsSvc from "../src/services/account-limits.service";
import { CHAT_WONDER_API_KEY } from "../src/config";

// Opt into writes with a dedicated database name, e.g. ilovelawyer_tier_test.
const isolatedDb = process.env.DATABASE_URL && /^\/ilovelawyer_tier_(test|dev)$/.test(new URL(process.env.DATABASE_URL).pathname);
const describeBudget = process.env.RUN_TIER_DB_TESTS === "1" && isolatedDb ? describe : describe.skip;
describeBudget("tenant subscription model settings and provider budget", function () {
  this.timeout(30000);
  const marker = randomUUID();
  const adminId = randomUUID();
  const lawyerId = randomUUID();
  const model = "gpt-5.6-terra";
  const ph = randomUUID();
  const kr = randomUUID();
  const feature = "legal_chat";
  const adminAuth = () => ({ Authorization: `Bearer ${loginToken(adminId).accessToken}` });
  const patch = (tenant: string, planId: string, pin: string | null) => request(app)
    .patch(`/api/admin/tenants/${tenant}/settings/tenants/${tenant}/payment-plans/${planId}`).set(adminAuth()).send({ defaultAiModel: pin });
  const open = (id: string = randomUUID(), tenantCode = "PH") => TierModelBudgetSvc.open({ userId: lawyerId, tenantCode, actionId: id, feature });
  const callback = (stage: string, header: string, data: object) => request(app)
    .post(`/api/tier-model-budget/${stage}`).set("x-api-key", CHAT_WONDER_API_KEY).set("x-routing-tier", header).send(data);
  before(async () => {
    for (const [code, planId] of [["PH", ph], ["KR", kr]]) {
      const t = await prisma.tenant.upsert({ where: { code }, create: { code, name: code }, update: {} });
      await prisma.paymentPlan.create({ data: { id: planId, tenantId: t.id, code: marker, name: "QA tier",
        feeUsd: 9, includedAllowanceUsd: .25, stripePriceId: `fixture_${marker}`, priceMinor: 900 } });
      if (code === "PH") await prisma.user.create({ data: { id: lawyerId, tenantId: t.id, paymentPlanId: ph, username: lawyerId,
        email: `${lawyerId}@example.com`, role: "LAWYER", approvalStatus: "ACTIVE" } });
    }
    await prisma.paymentPlanSubscription.create({ data: { userId: lawyerId, paymentPlanId: ph, status: "ACTIVE", provider: "DUMMY" } });
    await prisma.user.create({ data: { id: adminId, username: adminId, email: `${adminId}@example.com`, role: "ADMIN" } });
  });
  after(async () => {
    const ids = (await prisma.tierModelAction.findMany({ where: { userId: lawyerId }, select: { id: true } })).map(row => row.id);
    await prisma.tierModelCall.deleteMany({ where: { actionId: { in: ids } } });
    await prisma.tierModelAction.deleteMany({ where: { userId: lawyerId } });
    await prisma.llmUsage.deleteMany({ where: { userId: lawyerId } });
    await prisma.user.deleteMany({ where: { id: { in: [adminId, lawyerId] } } });
    await prisma.paymentPlan.deleteMany({ where: { id: { in: [ph, kr] } } });
  });
  it("rejects cross-market, KR DeepSeek and unpriced model selections, preserves pricing and inherits by default", async () => {
    expect(await open()).to.equal(null);
    for (const [tenant, planId, pin] of [["KR", kr, "deepseek-chat"], ["PH", ph, "gpt-5.6-luna"], ["PH", ph, "unpriced"]])
      await patch(tenant, planId, pin).expect(400);
    const cross = await patch("KR", ph, model);
    expect([403, 404]).to.include(cross.status);
    const settings = await request(app).get("/api/admin/tenants/KR/settings").set(adminAuth()).expect(200);
    expect(settings.body.tenants[0].tierModelOptions.map((p: {model: string}) => p.model)).to.deep.equal([model]);
    await patch("PH", ph, model).expect(200);
    const saved = await prisma.paymentPlan.findUniqueOrThrow({ where: { id: ph } });
    expect([saved.defaultAiModel, saved.priceMinor, saved.feeUsd, saved.includedAllowanceUsd, saved.stripePriceId])
      .to.deep.equal([model, 900, 9, .25, `fixture_${marker}`]);
  });
  it("serializes racing reservations, freezes in-flight model, settles each pass once and retains ambiguous spend", async () => {
    await patch("PH", ph, model).expect(200);
    const results = await Promise.allSettled([open(), open()]);
    const ready = results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : []);
    expect(ready).to.have.length(1);
    expect(results.flatMap(r => r.status === "rejected" ? [r.reason.code] : [])).to.deep.equal(["TIER_AI_BUDGET_EXHAUSTED"]);
    const pin = ready[0];
    expect(pin.tenant).to.equal("PH");
    expect((await AccountLimitsSvc.allowanceInfo(lawyerId)).remainingUsd).to.equal(0);
    await patch("PH", ph, null).expect(200);
    expect((await open(pin.actionId))?.model).to.equal(model);
    expect(await open()).to.equal(null);
    const callId = randomUUID();
    const auth = { model, callId, inputTokens: 1000, maxOutputTokens: 99999 };
    await callback("authorize", `${pin.header}x`, auth).expect(403);
    await callback("authorize", pin.header, { ...auth, model: "deepseek-chat" }).expect(403);
    const result = await callback("authorize", pin.header, auth).expect(200);
    expect(result.body.maxOutputTokens).to.equal(20666);
    await callback("authorize", pin.header, auth).expect(409);
    const usage = { model, callId, inputTokens: 100, cachedInputTokens: 50, outputTokens: 10 };
    for (let i = 0; i < 2; i++) expect((await callback("settle", pin.header, usage).expect(200)).body.costMicros).to.equal(230);
    await callback("settle", pin.header, { ...usage, outputTokens: 11 }).expect(409);
    const secondId = randomUUID();
    await callback("authorize", pin.header, { ...auth, callId: secondId, maxOutputTokens: 5 }).expect(200);
    await TierModelBudgetSvc.close(pin.actionId);
    await callback("authorize", pin.header, { ...auth, callId: randomUUID() }).expect(409);
    const rows = await prisma.llmUsage.findMany({ where: { tierActionId: pin.actionId } });
    expect(rows).to.have.length(2);
    expect(rows.find(r => r.tierCallId === callId)).to.include({ source: "REPORTED", decisionSource: "tier", tierPlanId: ph, estimatedCostUsd: .00023 });
    expect(rows.find(r => r.tierCallId === secondId)).to.include({ source: "ESTIMATED", success: false, estimatedCostUsd: .00206 });
    const overflow = { ...usage, callId: secondId, providerModel: `${model}-2026-11-30`, outputTokens: 1000 };
    const capped = await callback("settle", pin.header, overflow).expect(200);
    expect(capped.body.costMicros).to.equal(2060);
    const overage = await prisma.tierModelCall.findUniqueOrThrow({ where: { id: secondId } });
    expect(overage).to.include({ settledMicros: 2060, providerCostMicros: 12110 });
    expect((await prisma.llmUsage.findUniqueOrThrow({ where: { tierCallId: secondId } })).model).to.equal(overflow.providerModel);
  });
  it("checks account role, tenant, paid entitlement and trial status at the start of each new action", async () => {
    await patch("PH", ph, model).expect(200);
    const outcome = async () => open().then(v => v?.model ?? null, err => err.code ?? err.statusCode);
    expect(await open(undefined, "UK").then(() => 0, e => e.statusCode)).to.equal(403);
    await prisma.paymentPlanSubscription.updateMany({ where: { userId: lawyerId }, data: { status: "CANCELED" } });
    expect(await outcome()).to.equal(null);
    const update = (data: object) => prisma.user.update({ where: { id: lawyerId }, data });
    await update({ planTrialEndsAt: new Date(Date.now() - 1000) });
    expect(await outcome()).to.equal("PLAN_TRIAL_ENDED");
    await update({ planTrialEndsAt: new Date(Date.now() + 3600000), role: "USER" });
    expect(await outcome()).to.equal(null);
    await update({ role: "LAWYER", approvalStatus: "PENDING" });
    expect(await outcome()).to.equal(403);
    await update({ approvalStatus: "ACTIVE" });
    const trial = await open();
    expect(trial?.model).to.equal(model);
    await TierModelBudgetSvc.close(trial!.actionId);
  });

  it("rejects a PH Student pin at create, edit and dispatch, while allowing an existing pin to be cleared", async () => {
    const createPath = "/api/admin/tenants/PH/settings/tenants/PH/payment-plans";
    await request(app).post(createPath).set(adminAuth()).send({ code: "StUdEnT", name: "Academic",
      priceMinor: 100, includedAllowanceUsd: 1, caseLimit: 1, defaultAiModel: model }).expect(400);
    await patch("PH", ph, model).expect(200);
    const pending = (await open())!;
    await prisma.paymentPlan.update({ where: { id: ph }, data: { code: "sTUdent" } });
    try {
      await patch("PH", ph, model).expect(400);
      expect(await open()).to.equal(null);
      expect(await open(pending.actionId)).to.equal(null);
      await callback("authorize", pending.header, { model, callId: randomUUID(), inputTokens: 10, maxOutputTokens: 10 }).expect(403);
      await patch("PH", ph, null).expect(200);
      expect((await prisma.paymentPlan.findUniqueOrThrow({ where: { id: ph } })).defaultAiModel).to.equal(null);
      await prisma.paymentPlan.update({ where: { id: kr }, data: { code: "sTUdent" } });
      await patch("KR", kr, model).expect(200);
    } finally {
      await TierModelBudgetSvc.close(pending.actionId);
      await prisma.paymentPlan.update({ where: { id: ph }, data: { code: marker } });
      await prisma.paymentPlan.update({ where: { id: kr }, data: { code: marker } });
    }
  });
});
