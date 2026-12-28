import { expect } from "chai";
import { after, afterEach, before, beforeEach, describe, it } from "mocha";
import { randomUUID } from "crypto";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import ClientCaseSvc, { type ClientWorkspace } from "../src/services/client-case.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import LawyerProfileRepo from "../src/repositories/lawyer-profile.repository";
import LegacyConversationSvc from "../src/services/client-legacy-conversation.service";
import * as conversations from "../src/services/client-conversation.service";
import { consultationPreview } from "../src/services/consultation-disclosure.service";
import { issueScope, sendScoped } from "../src/markets/kr/scoped-consent";
import { approvalPermissions, KR_SCOPED_CONSENT, KR_SCOPED_SHARING, krSharingVersion, requestPermissions } from "../src/markets/kr/consultation";
import HttpError from "../src/utils/http-error";

// The lawyer a client chooses before they have a case (ilovelawyer-client#394), kept on the case.
// Against the dev database, on this spec's own accounts and cases only, all removed afterwards.

async function errorOf(run: () => Promise<unknown>) {
  try {
    await run();
  } catch (error) {
    const { statusCode, code } = error as HttpError;
    return { statusCode, code };
  }
  throw new Error("expected an error");
}

describe("The lawyer chosen before the case", function () {
  this.timeout(20_000);
  const userIds: string[] = [];
  const orgIds: string[] = [];
  const areaIds: string[] = [];
  let me: { userId: string; workspace: ClientWorkspace };
  let stranger: { userId: string; workspace: ClientWorkspace };
  let uk: string;
  let kr: string;
  let unverified: string;

  async function account(tenantCode: "UK" | "KR", role: "USER" | "LAWYER") {
    const tenant = await prisma.tenant.upsert({ where: { code: tenantCode }, create: { code: tenantCode, name: tenantCode }, update: {} });
    const name = `chosen-${randomUUID().slice(0, 8)}`;
    const user = await prisma.user.create({ data: { username: name, name: "Jane Smith", email: `${name}@fixture.invalid`, role, tenantId: tenant.id } });
    userIds.push(user.id);
    return { user, tenant };
  }

  async function client(tenantCode: "UK" | "KR" = "UK") {
    const { user, tenant } = await account(tenantCode, "USER");
    const org = await prisma.organization.create({
      data: { name: "Fixture", slug: user.username, isPersonal: true, createdById: user.id, tenantId: tenant.id,
        members: { create: { userId: user.id, role: "OWNER", status: "ACCEPTED" } } },
    });
    orgIds.push(org.id);
    return { userId: user.id, workspace: { id: org.id, role: "OWNER", tenantCode } as ClientWorkspace };
  }

  async function lawyer(country: "UK" | "KR", verificationStatus: "VERIFIED" | "PENDING" = "VERIFIED") {
    const { user } = await account(country, "LAWYER");
    const area = await prisma.practiceArea.create({ data: { name: user.username, country, caseArea: "EMPLOYMENT" } });
    areaIds.push(area.id);
    await prisma.lawyerClientProfile.create({
      data: { userId: user.id, country, verificationStatus, acceptingRequests: true, practiceAreas: { create: { practiceAreaId: area.id } },
        ...(country === "UK" ? { ukRegistration: { create: { qualifiedJurisdictions: ["Scotland"] } } } : {}) },
    });
    return user.id;
  }

  const newCase = (chosenLawyerId?: string | null) =>
    ClientCaseSvc.create(me.workspace, me.userId, { title: "Unpaid wages", areas: ["EMPLOYMENT"], ukJurisdiction: null, chosenLawyerId });
  const stored = async (id: string) => (await prisma.case.findUniqueOrThrow({ where: { id } })).chosenLawyerId;
  const ask = (caseId: string) =>
    ClientRequestRepo.create({ caseId, clientId: me.userId, note: "", consentVersion: "v1", consentAcceptedAt: new Date(), requestedLawyerId: uk });

  before(async () => {
    await prisma.caseArea.upsert({ where: { country_code: { country: "KR", code: "EMPLOYMENT" } }, create: { country: "KR", code: "EMPLOYMENT", name: "노동", description: "노동" }, update: {} });
    me = await client();
    stranger = await client();
    uk = await lawyer("UK");
    kr = await lawyer("KR");
    unverified = await lawyer("UK", "PENDING");
  });

  after(async () => {
    await prisma.case.deleteMany({ where: { organizationId: { in: orgIds } } });
    await prisma.organization.deleteMany({ where: { id: { in: orgIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await prisma.practiceArea.deleteMany({ where: { id: { in: areaIds } } });
  });

  it("goes with the case when it's made, and is read back with what they take", async () => {
    const jane = { id: uk, name: "Jane Smith", caseAreas: ["EMPLOYMENT"], qualifiedJurisdictions: ["Scotland"] };
    const made = await newCase(uk);
    expect(made.chosenLawyer).to.deep.equal(jane);
    expect((await ClientCaseSvc.get(me.workspace, made.id)).chosenLawyer).to.deep.equal(jane);
    expect((await ClientCaseSvc.list(me.workspace)).find((c) => c.id === made.id)?.chosenLawyer).to.deep.equal(jane);
  });

  it("makes the case all the same without one, or with one who isn't listed on the client's site", async () => {
    for (const id of [undefined, null, kr, unverified, me.userId, randomUUID()]) {
      const made = await newCase(id);
      expect(made.chosenLawyer).to.equal(null);
      expect(await stored(made.id)).to.equal(null);
    }
  });

  it("is set and cleared by the client, for a listed lawyer and their own case only", async () => {
    const { id } = await newCase();
    expect((await ClientCaseSvc.chooseLawyer(me.workspace, id, uk)).chosenLawyer?.id).to.equal(uk);
    for (const other of [kr, unverified, me.userId]) {
      expect(await errorOf(() => ClientCaseSvc.chooseLawyer(me.workspace, id, other))).to.deep.equal({ statusCode: 404, code: "LAWYER_NOT_FOUND" });
    }
    expect((await errorOf(() => ClientCaseSvc.chooseLawyer(stranger.workspace, id, null))).statusCode).to.equal(404);
    expect(await stored(id)).to.equal(uk);
    expect((await ClientCaseSvc.chooseLawyer(me.workspace, id, null)).chosenLawyer).to.equal(null);
    expect(await stored(id)).to.equal(null);
  });

  it("doesn't count as a change to the case, which would refuse a chat answer being written", async () => {
    const { id } = await newCase();
    const changed = async () => (await prisma.case.findUniqueOrThrow({ where: { id } })).updatedAt.getTime();
    const before = await changed();
    await ClientCaseSvc.chooseLawyer(me.workspace, id, uk);
    expect(await changed()).to.equal(before);
    await ClientCaseSvc.chooseLawyer(me.workspace, id, null);
    expect(await changed()).to.equal(before);
    await ClientCaseSvc.chooseLawyer(me.workspace, id, uk);
    await ask(id);
    expect(await stored(id)).to.equal(null);
    expect(await changed()).to.equal(before);
  });

  it("isn't offered while they aren't verified", async () => {
    const { id } = await newCase(uk);
    await prisma.lawyerClientProfile.update({ where: { userId: uk }, data: { verificationStatus: "PENDING" } });
    try {
      expect((await ClientCaseSvc.get(me.workspace, id)).chosenLawyer).to.equal(null);
    } finally {
      await prisma.lawyerClientProfile.update({ where: { userId: uk }, data: { verificationStatus: "VERIFIED" } });
    }
  });

  it("goes when a request is made, and can't be set while it's open", async () => {
    const { id } = await newCase(uk);
    const sent = await ask(id);
    expect(await stored(id)).to.equal(null);
    expect(await errorOf(() => ClientCaseSvc.chooseLawyer(me.workspace, id, uk))).to.deep.equal({ statusCode: 409, code: "REQUEST_ALREADY_OPEN" });
    expect((await ClientCaseSvc.chooseLawyer(me.workspace, id, null)).chosenLawyer).to.equal(null);
    await prisma.clientRequest.update({ where: { id: sent.id }, data: { status: "WITHDRAWN" } });
    expect((await ClientCaseSvc.chooseLawyer(me.workspace, id, uk)).chosenLawyer?.id).to.equal(uk);
  });

  it("goes with a Korean request that carries its consents", async () => {
    const seoul = await client("KR");
    const issuance = process.env.KR_UPFRONT_CONSENT_ENABLED;
    process.env.KR_UPFRONT_CONSENT_ENABLED = "true";
    try {
      const { id } = await ClientCaseSvc.create(seoul.workspace, seoul.userId, { title: "임금 체불", areas: ["EMPLOYMENT"], ukJurisdiction: null, chosenLawyerId: kr });
      expect(await stored(id)).to.equal(kr);
      const { summaryVersion } = await consultationPreview(seoul.workspace, id);
      const selection = { lawyerId: kr, summaryVersion, sharedDocumentIds: [], shareConversation: false };
      const { scopeToken } = await issueScope(seoul.workspace, seoul.userId, id, { ...selection, consentVersion: KR_SCOPED_CONSENT, sharingVersion: KR_SCOPED_SHARING });
      await sendScoped(seoul.workspace, seoul.userId, {
        ...selection,
        caseId: id,
        consentAccepted: true,
        consentVersion: KR_SCOPED_CONSENT,
        sharing: { version: krSharingVersion(true), purposes: requestPermissions.map((p) => p.purpose), names: [] },
        approvalConsent: { sharingVersion: KR_SCOPED_SHARING, purposes: approvalPermissions.map((p) => p.purpose), scopeToken },
      }, randomUUID());
      expect(await stored(id)).to.equal(null);
    } finally {
      if (issuance === undefined) delete process.env.KR_UPFRONT_CONSENT_ENABLED;
      else process.env.KR_UPFRONT_CONSENT_ENABLED = issuance;
    }
  });

  it("never outlasts a request made at the same moment", async () => {
    for (let i = 0; i < 10; i++) {
      const { id } = await newCase();
      await Promise.allSettled([ClientCaseSvc.chooseLawyer(me.workspace, id, uk), ask(id)]);
      expect(await stored(id)).to.equal(null);
    }
  });

  it("goes with the lawyer's account, and the case stays", async () => {
    const leaving = await lawyer("UK");
    const { id } = await newCase(leaving);
    await prisma.user.delete({ where: { id: leaving } });
    expect((await ClientCaseSvc.get(me.workspace, id)).chosenLawyer).to.equal(null);
  });

  describe("from a story", () => {
    const { sendConversationTurn, openConversation } = conversations;
    const { get } = ClientIntakeSvc;
    const { findVerifiedById } = LawyerProfileRepo;
    let filedTo: string | null;
    beforeEach(() => {
      Object.assign(conversations, {
        openConversation: async () => ({ id: "thread", messages: [] }),
        sendConversationTurn: async () => ({ id: "thread", caseId: filedTo, messages: [], accountMessages: [] }),
      });
      (ClientIntakeSvc as any).get = async () => ({ people: [], facts: [], formFields: { parties: [], witnesses: [] } });
    });
    afterEach(() => {
      Object.assign(conversations, { sendConversationTurn, openConversation });
      ClientIntakeSvc.get = get;
      LawyerProfileRepo.findVerifiedById = findVerifiedById;
    });
    const story = (lawyerId?: string) => LegacyConversationSvc.story(me.workspace, me.userId, "They never paid me.", undefined, "key", lawyerId);

    it("goes with the case the story makes, and a resend keeps what the case has", async () => {
      filedTo = (await newCase()).id;
      expect((await story(uk)).case?.chosenLawyer?.id).to.equal(uk);
      const other = await lawyer("UK");
      expect((await story(other)).case?.chosenLawyer?.id).to.equal(uk);
    });

    it("is left out when no case is made or the lawyer can't be read, and the story still goes through", async () => {
      filedTo = null;
      expect((await story(uk)).case).to.equal(null);
      filedTo = (await newCase()).id;
      LawyerProfileRepo.findVerifiedById = async () => { throw new Error("database down"); };
      expect((await story(uk)).case?.chosenLawyer).to.equal(null);
    });
  });

  it("is taken by the routes", async () => {
    const call = (method: "post" | "put", path: string, body: object, as = me.userId) =>
      request(app)[method](`/api/client${path}`).set({ Authorization: `Bearer ${loginToken(as).accessToken}` }).send(body);
    const made = await call("post", "/cases", { title: "Wages", areas: ["EMPLOYMENT"], ukJurisdiction: null, chosenLawyerId: uk });
    expect(made.status).to.equal(201);
    expect(made.body.chosenLawyer.id).to.equal(uk);
    const path = `/cases/${made.body.id}/chosen-lawyer`;
    expect((await call("put", path, { lawyerId: null }, stranger.userId)).status).to.equal(404);
    expect((await call("put", path, {})).status).to.equal(400);
    const cleared = await call("put", path, { lawyerId: null });
    expect(cleared.status).to.equal(200);
    expect(cleared.body.chosenLawyer).to.equal(null);
  });
});
