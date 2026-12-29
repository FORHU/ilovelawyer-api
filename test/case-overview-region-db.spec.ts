/** The region a client gave and the other side for the case list, stored and read back (#928).
 * Needs Postgres (DATABASE_URL), like test/account-purge-integration.spec.ts. */
import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import { randomUUID } from "crypto";
import prisma from "../src/lib/prisma";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import ClientIntakeRepo from "../src/repositories/client-intake.repository";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ConsentSvc from "../src/services/consent.service";
import AiGenerationQueue from "../src/queues/ai-generation.queue";
import { afterEach, beforeEach } from "mocha";

const model = require("../src/utils/chatWonder");

describe("Case region and other side, stored (#928)", () => {
  const made: { userIds: string[]; orgIds: string[] } = { userIds: [], orgIds: [] };

  async function workspaceFor(market: "UK" | "KR", name: string) {
    const suffix = randomUUID();
    const tenant = await prisma.tenant.upsert({ where: { code: market }, create: { code: market, name: market }, update: {} });
    const user = await prisma.user.create({ data: { username: suffix, email: `${suffix}@fixture.invalid`, tenantId: tenant.id, name } });
    const organization = await prisma.organization.create({ data: { createdById: user.id, tenantId: tenant.id, isPersonal: true, name: "Fixture", slug: suffix } });
    await prisma.organizationMember.create({ data: { userId: user.id, organizationId: organization.id, role: "OWNER" } });
    made.userIds.push(user.id);
    made.orgIds.push(organization.id);
    return { userId: user.id, organizationId: organization.id };
  }

  after(async () => {
    await prisma.case.deleteMany({ where: { organizationId: { in: made.orgIds } } });
    await prisma.organizationMember.deleteMany({ where: { organizationId: { in: made.orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: made.orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: made.userIds } } });
  });

  let kr: { userId: string; organizationId: string };
  before(async () => { kr = await workspaceFor("KR", "Choi Yun-a"); });

  it("keeps a region apart from the town, and an edit made meanwhile wins", async () => {
    const matter = await prisma.case.create({ data: { ...kr, caseName: "Workplace verbal abuse", jurisdiction: "수원" } });
    const row = (await ClientCaseRepo.findById(matter.id, kr.organizationId))!;
    expect(row.region).to.equal(null);
    expect(await ClientCaseRepo.fillStoryRegion(row, kr.organizationId, { region: "경기도" })).to.equal(true);
    const saved = await prisma.case.findUniqueOrThrow({ where: { id: matter.id } });
    expect([saved.jurisdiction, saved.region, saved.ukJurisdiction]).to.deep.equal(["수원", "경기도", null]);
    // The row as read before is out of date now: nothing is written over the newer value.
    expect(await ClientCaseRepo.fillStoryRegion(row, kr.organizationId, { region: "서울특별시" })).to.equal(false);
    expect((await prisma.case.findUniqueOrThrow({ where: { id: matter.id } })).region).to.equal("경기도");
    const source = (await ClientIntakeRepo.findCaseForIntake(matter.id))!;
    expect([source.region, source.organization?.members?.[0]?.user.name]).to.deep.equal(["경기도", "Choi Yun-a"]);
    expect((await ClientCaseSvc.get({ id: kr.organizationId, role: "OWNER", tenantCode: "KR" }, matter.id)).region).to.equal("경기도");
  });

  it("sets the part of the UK alone, keeping the town", async () => {
    const uk = await workspaceFor("UK", "Euan MacLeod");
    const matter = await prisma.case.create({ data: { ...uk, caseName: "Black mould", jurisdiction: "Glasgow" } });
    const row = (await ClientCaseRepo.findById(matter.id, uk.organizationId))!;
    expect(await ClientCaseRepo.fillStoryRegion(row, uk.organizationId, { ukJurisdiction: "Scotland" }, new Date())).to.equal(true);
    const saved = await prisma.case.findUniqueOrThrow({ where: { id: matter.id } });
    expect([saved.jurisdiction, saved.ukJurisdiction, saved.outsideUk, saved.region]).to.deep.equal(["Glasgow", "Scotland", false, null]);
  });

  it("gives the case list the overview's other side when nobody was entered on the form", async () => {
    const workspace = { id: kr.organizationId, role: "OWNER" as const, tenantCode: "KR" as const };
    const named = await prisma.case.create({ data: { ...kr, caseName: "Workplace harassment" } });
    const entered = await prisma.case.create({ data: { ...kr, caseName: "Moved to another team", parties: { create: [{ name: "Seo Dong-jin", designation: "Opposing party" }] } } });
    const old = await prisma.case.create({ data: { ...kr, caseName: "Deposit" } });
    const opponents = [{ name: "Reverb Commerce Co., Ltd." }, { name: "Seo Dong-jin" }, { name: "Reverb Commerce Co., Ltd." }];
    await prisma.caseClientIntake.create({ data: { caseId: named.id, data: { sourceValidationVersion: 1, formFields: { opponents } } } });
    await prisma.caseClientIntake.create({ data: { caseId: entered.id, data: { sourceValidationVersion: 1, formFields: { opponents: [{ name: "Reverb Commerce" }] } } } });
    await prisma.caseClientIntake.create({ data: { caseId: old.id, data: { formFields: { opponents } } } });

    const names = await ClientIntakeRepo.otherSideNames([named.id, old.id]);
    expect(names.get(named.id)).to.deep.equal(["Reverb Commerce Co., Ltd.", "Seo Dong-jin"]);
    expect(names.has(old.id)).to.equal(false);

    const list = await ClientCaseSvc.list(workspace);
    const card = (id: string) => list.find((c) => c.id === id)!;
    expect(card(named.id).otherSide).to.deep.equal(["Reverb Commerce Co., Ltd.", "Seo Dong-jin"]);
    expect([card(entered.id).others.map((o) => o.name), card(entered.id).otherSide]).to.deep.equal([["Seo Dong-jin"], []]);
    expect(card(old.id).otherSide).to.deep.equal([]);
  });
});

describe("A UK damp and mould case read end to end (#928)", () => {
  const NOTE = "What happened: My name is Euan MacLeod. Black mould is growing in my son Callum's bedroom. The letting agent, Clydeview Lettings Ltd, says it is our fault. " +
    "Dr A. Fraser at Partick Medical Practice wrote that the mould affects Callum's asthma.\n\nWhat I want: I want the mould fixed.";
  // What the reader gave in the QA run: no client, the child and the practice as parties, role words twice, one line five times.
  const READING = {
    people: [
      { name: "Clydeview Lettings Ltd", role: "letting agent", kind: "opponent", sources: ["F1"] },
      { name: "letting agent", role: "letting agent", kind: "opponent", sources: ["F1"] },
      { name: "Callum", role: "client's son and person affected by asthma", kind: "unknown", sources: ["F1"] },
      { name: "son", role: "son", kind: "other", sources: ["F1"] },
      { name: "Dr A. Fraser", role: "GP", kind: "unknown", sources: ["F1"] },
      { name: "Partick Medical Practice", role: "medical practice", kind: "unknown", sources: ["F1"] },
    ],
    relationship: ["Black mould is growing in my son Callum's bedroom", "The letting agent, Clydeview Lettings Ltd, says it is our fault"]
      .map(text => ({ text, display: "The client rents the flat.", sources: ["F1"] })),
    goals: [{ text: "I want the mould fixed.", display: "The client wants the mould fixed.", sources: ["F1"] }],
    facts: [{ text: "Dr A. Fraser at Partick Medical Practice wrote that the mould affects Callum's asthma", display: "Dr A. Fraser wrote that the mould affects his son's asthma.", sources: ["F1"] }],
  };
  let scope: { workspace: ClientWorkspace; userId: string };
  let jobs: any[], output: object;
  const restore: (() => void)[] = [];
  function stub(target: any, key: string, fn: Function) {
    const previous = target[key];
    target[key] = fn;
    restore.push(() => { target[key] = previous; });
  }

  beforeEach(async () => {
    const userId = randomUUID();
    await prisma.tenant.upsert({ where: { code: "UK" }, create: { code: "UK", name: "United Kingdom" }, update: {} });
    await prisma.caseArea.upsert({ where: { country_code: { country: "UK", code: "HOUSING" } }, create: { country: "UK", code: "HOUSING", name: "Housing", description: "" }, update: {} });
    await prisma.user.create({ data: { id: userId, email: `${userId}@example.invalid`, username: userId, name: "UK2", tenant: { connect: { code: "UK" } } } });
    scope = { userId, workspace: await ClientCaseSvc.workspaceFor(userId, "Client") };
    jobs = [];
    output = READING;
    stub(ConsentSvc, "mayRunAi", async () => true);
    stub(AiGenerationQueue, "enqueue", (job: any) => { jobs.push(job); });
    stub(model, "getChatWonderSessionId", async () => "controlled");
    stub(model, "callChatWonderRest", async (prompt: string) => {
      if (prompt.includes("You are organising a client's intake conversation")) return { response: JSON.stringify(output) };
      if (prompt.includes("Verify each proposed claim")) return { response: JSON.stringify({ supported: JSON.parse(prompt.split("\n").at(-1)!).map((r: { id: string }) => r.id) }) };
      if (prompt.includes("Review the quoted current case details")) return { response: JSON.stringify({ withdrawn: [] }) };
      if (prompt.includes("Extract the location")) return { response: "{}" };
      const input = (() => { try { return JSON.parse(prompt.slice(prompt.indexOf("\n") + 1)); } catch { return {}; } })();
      if ("proposed" in input) return { response: JSON.stringify({ accepted: input.proposed.map((_: unknown, i: number) => i) }) };
      return { response: "{}" };
    });
  });
  afterEach(async () => {
    for (const undo of restore.splice(0)) undo();
    const { userId } = scope;
    await prisma.case.deleteMany({ where: { userId } });
    await prisma.organizationMember.deleteMany({ where: { userId } });
    await prisma.organization.deleteMany({ where: { createdById: userId } });
    await prisma.user.deleteMany({ where: { id: userId } });
  });

  it("lists the client, keeps the child and the GP practice out of Parties, and stores Scotland for a case in Glasgow", async () => {
    const { id: caseId } = await ClientCaseSvc.create(scope.workspace, scope.userId,
      { title: "Black mould in my son's bedroom not fixed", areas: ["HOUSING"], ukJurisdiction: null, outsideUk: false, where: "Glasgow", notes: NOTE } as any);
    // Made now, the case takes Scotland from its town straight away.
    expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).ukJurisdiction).to.equal("Scotland");
    // A case made before this, like the QA one, gets it when its overview is read.
    await prisma.case.update({ where: { id: caseId }, data: { ukJurisdiction: null } });
    const job = jobs.shift();
    await ClientIntakeSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt);
    // Read once: storing the region doesn't call for another read.
    expect(jobs).to.be.empty;

    const saved = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    expect([saved.jurisdiction, saved.ukJurisdiction]).to.deep.equal(["Glasgow", "Scotland"]);
    expect((await ClientCaseSvc.get(scope.workspace, caseId)).ukJurisdiction).to.equal("Scotland");

    const intake = await ClientIntakeSvc.get(scope.workspace, caseId);
    expect(intake.people.map(p => [p.name, p.kind])).to.deep.equal([
      ["Euan MacLeod", "client"], ["Clydeview Lettings Ltd", "opponent"], ["Callum", "other"], ["Dr A. Fraser", "other"], ["Partick Medical Practice", "other"]]);
    expect(intake.formFields.parties.map(p => p.name)).to.deep.equal(["Euan MacLeod", "Clydeview Lettings Ltd"]);
    expect(intake.formFields.venue).to.equal("Scotland");
    expect(intake.formFields.relationship.map(r => r.display)).to.deep.equal(["The client rents the flat."]);
    expect(intake.facts.map(f => f.display ?? f.text)).to.deep.equal(["Dr A. Fraser wrote that the mould affects the client's son's asthma."]);
  });

  it("stores the part of the UK the client gave in the interview", async () => {
    const { id: caseId } = await ClientCaseSvc.create(scope.workspace, scope.userId,
      { title: "Black mould", areas: ["HOUSING"], ukJurisdiction: null, outsideUk: false } as any);
    await prisma.intakeMessage.create({ data: { caseId, role: "user", content: "The letting agent will not fix the mould in my son's bedroom.", userId: scope.userId, createdAt: new Date(Date.now() - 3000) } });
    await prisma.intakeMessage.create({ data: { caseId, role: "assistant", content: "Which part of the UK is the flat in?", userId: scope.userId, createdAt: new Date(Date.now() - 2000) } });
    await prisma.intakeMessage.create({ data: { caseId, role: "user", content: "Scotland", userId: scope.userId, createdAt: new Date(Date.now() - 1000) } });
    output = { people: [{ name: "letting agent", role: "letting agent", kind: "opponent", sources: ["M1"] }], goals: [{ text: "The letting agent will not fix the mould", sources: ["M1"] }] };
    await ClientIntakeSvc.beginQueued(scope.workspace, scope.userId, caseId);
    const job = jobs.pop();
    await ClientIntakeSvc.runQueued(job.caseId, job.userId, job.intakeStartedAt);
    const saved = await prisma.case.findUniqueOrThrow({ where: { id: caseId } });
    expect([saved.jurisdiction, saved.ukJurisdiction]).to.deep.equal([null, "Scotland"]);
    expect((await ClientIntakeSvc.get(scope.workspace, caseId)).formFields.venue).to.equal("Scotland");
  });
});
