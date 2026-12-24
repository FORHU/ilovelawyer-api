/** ilovelawyer-api#920 on PostgreSQL: a change a client makes to their case through the client
 * routes keeps their app language on it (Case.clientAppLanguage), and the KR analysis language read
 * by the background case strategy run follows it. Runs on a migrated disposable local database
 * (DATABASE_URL on localhost, database name qa_281_*), as test/client-document-folders.spec.ts does. */
import { expect } from "chai";
import { randomUUID } from "crypto";
import express from "express";
import { after, before, describe, it } from "mocha";
import request from "supertest";
import prisma from "../src/lib/prisma";
import errorHandler from "../src/middleware/error-handler.middleware";
import clientRoutes from "../src/routes/client.route";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientCaseRepo from "../src/repositories/client-case.repository";
import { forgetRecordedAppLanguages } from "../src/middleware/record-case-app-language.middleware";
import { krCaseAnalysisLanguage } from "../src/utils/case-analysis-language";
import loginToken from "../src/utils/loginToken";

const db = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(db.hostname) && /^\/qa_281_[a-z0-9_]+$/.test(db.pathname);

(isolated ? describe : describe.skip)("KR client case app language on PostgreSQL", function () {
  this.timeout(30000);
  const app = express().use(express.json()).use("/api/client", clientRoutes).use(errorHandler);

  async function client(site: string) {
    const tenant = await prisma.tenant.upsert({ where: { code: site }, create: { code: site, name: site }, update: {} });
    const username = `lang-${randomUUID()}`;
    const user = await prisma.user.create({ data: { username, email: `${username}@fixture.invalid`, role: "USER", tenantId: tenant.id } });
    const ws = await ClientCaseSvc.workspaceFor(user.id, username);
    const matter = await prisma.case.create({ data: { userId: user.id, organizationId: ws.id, caseName: "Jeonse deposit", language: "ko" } });
    return { userId: user.id, workspaceId: ws.id, caseId: matter.id, token: loginToken(user.id).accessToken };
  }
  type Actor = Awaited<ReturnType<typeof client>>;
  let me: Actor, other: Actor;
  const stored = async (caseId: string) => (await prisma.case.findUnique({ where: { id: caseId }, select: { clientAppLanguage: true } }))?.clientAppLanguage;
  const newFolder = (who: Actor, caseId: string, language?: string) => {
    const req = request(app).post(`/api/client/cases/${caseId}/folders`).set("Authorization", `Bearer ${who.token}`);
    if (language) req.set("X-App-Language", language);
    return req.send({ name: `Folder ${randomUUID().slice(0, 8)}` });
  };

  before(async () => {
    forgetRecordedAppLanguages();
    me = await client("KR");
    other = await client("KR");
  });
  after(async () => {
    for (const actor of [me, other].filter(Boolean)) {
      await prisma.case.deleteMany({ where: { organizationId: actor.workspaceId } });
      await prisma.organization.delete({ where: { id: actor.workspaceId } });
      await prisma.user.delete({ where: { id: actor.userId } });
    }
  });

  it("starts with no app language, so the KR case's own language is used", async () => {
    expect(await stored(me.caseId)).to.equal(null);
    expect(await krCaseAnalysisLanguage(me.caseId, "KR")).to.equal("ko");
  });

  it("keeps the app language of a change on the case, and the background analysis follows it", async () => {
    await newFolder(me, me.caseId, "en").expect(201);
    expect(await stored(me.caseId)).to.equal("en");
    expect(await krCaseAnalysisLanguage(me.caseId, "KR")).to.equal("en");
  });

  it("follows the client when they switch the app back to Korean", async () => {
    await newFolder(me, me.caseId, "ko").expect(201);
    expect(await stored(me.caseId)).to.equal("ko");
    expect(await krCaseAnalysisLanguage(me.caseId, "KR")).to.equal("ko");
  });

  it("isn't changed by reads, or by calls without the header", async () => {
    await request(app).get(`/api/client/cases/${me.caseId}`).set("Authorization", `Bearer ${me.token}`).set("X-App-Language", "en").expect(200);
    await newFolder(me, me.caseId).expect(201);
    expect(await stored(me.caseId)).to.equal("ko");
  });

  it("can't be changed from another client's workspace", async () => {
    const res = await newFolder(other, me.caseId, "en");
    expect(res.status).to.equal(404);
    expect(await stored(me.caseId)).to.equal("ko");
  });

  it("writes nothing for a case outside the workspace, directly at the repository too", async () => {
    await ClientCaseRepo.recordAppLanguage(me.caseId, other.workspaceId, "en");
    expect(await stored(me.caseId)).to.equal("ko");
  });
});
