import { strict as assert } from "node:assert";
import { randomBytes, randomUUID } from "node:crypto";
import bcrypt from "bcrypt";
import cookieParser from "cookie-parser";
import express from "express";
import jwt from "jsonwebtoken";
import { before, describe, it } from "mocha";
import request from "supertest";
import prisma from "../src/lib/prisma";
import { requestContextMiddleware } from "../src/lib/request-context";
import errorHandler from "../src/middleware/error-handler.middleware";
import auth from "../src/routes/auth.route";
import client from "../src/routes/client.route";
import { TENANT_CODES, type TenantCode } from "../src/types/tenant-code";

// This suite seeds real accounts only inside a dedicated local QA database.
const url = new URL(process.env.DATABASE_URL || "postgres://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(url.hostname) && /^\/(?:qa_mobile_[a-z\d_]+|qa_281_ci)$/.test(url.pathname);
const headers = (code: TenantCode) => ({ "X-Client-App": "user", "X-Client-Tenant": code });
const app = express();
app.use(express.json(), cookieParser(), requestContextMiddleware);
app.use("/api/auth", auth);
app.use("/api/client", client);
app.use(errorHandler);

(isolated ? describe : describe.skip)("native client session and real case scope", () => {
  const users = new Map<TenantCode, { id: string; email: string; caseId: string }>();
  const password = randomBytes(24).toString("hex") + "Z!";
  const login = (tenant: TenantCode, email: string) => request(app).post("/api/auth/native/login")
    .set(headers(tenant)).send({ email, password, remember: true });
  const refresh = (tenant: TenantCode, refreshToken: string) => request(app).post("/api/auth/native/refresh")
    .set(headers(tenant)).send({ refreshToken });

  before(async () => {
    const hash = await bcrypt.hash(password, 4);
    for (const code of TENANT_CODES) {
      const tag = randomUUID();
      const tenant = await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name: code } });
      const user = await prisma.user.create({ data: { username: tag, email: `${tag}@example.com`, password: hash,
        role: "USER", tenantId: tenant.id, isEmailVerified: true, approvalStatus: "ACTIVE" } });
      const org = await prisma.organization.create({ data: { slug: tag, name: tag, isPersonal: true, tenantId: tenant.id, createdById: user.id } });
      await prisma.organizationMember.create({ data: { organizationId: org.id, userId: user.id } });
      const fixture = await prisma.case.create({ data: { organizationId: org.id, userId: user.id, caseName: `Mobile ${tag}` } });
      users.set(code, { id: user.id, email: user.email, caseId: fixture.id });
    }
  });

  for (const code of TENANT_CODES) {
    const other = TENANT_CODES.find(x => x !== code)!;
    it(`${code} signs in only to its client account, binds the bearer to the workspace and rejects a foreign case`, async () => {
      const me = users.get(code)!;
      const wrong = await login(other, me.email).expect(409);
      assert.equal(wrong.body.code, "WRONG_SITE");
      const signed = await login(code, me.email).expect(200);
      assert.equal(signed.headers["set-cookie"], undefined);
      assert.equal(signed.headers["cache-control"], "no-store");
      assert.deepEqual(signed.body.user, { id: me.id, role: "USER" });
      assert.equal(signed.body.tenantCode, code);
      const token = signed.body.accessToken;
      const claims = jwt.decode(token) as jwt.JwtPayload;
      assert.equal(claims.exp! - claims.iat!, 15 * 60);
      const get = (path: string) => request(app).get(path).set("Authorization", `Bearer ${token}`);
      const cases = await get("/api/client/cases").set(headers(code)).expect(200);
      assert.deepEqual(cases.body.map((x: { id: string }) => x.id), [me.caseId]);
      await get("/api/client/cases").expect(401);
      await get("/api/client/cases").set(headers(other)).expect(401);
      await get(`/api/client/cases/${users.get(other)!.caseId}`).set(headers(code)).expect(404);
      await get(`/api/client/cases/${me.caseId}`).set(headers(code)).expect(200);
    });

    it(`${code} rejects wrong-site refresh, rotates exactly once under contention and revokes the rotated session`, async () => {
      const me = users.get(code)!;
      const { body } = await login(code, me.email).expect(200);
      await refresh(other, body.refreshToken).expect(401);
      const both = await Promise.all([refresh(code, body.refreshToken), refresh(code, body.refreshToken)]);
      assert.deepEqual(both.map(r => r.status).sort(), [200,401]);
      const rotated = both.find(r => r.status === 200)!.body;
      assert.deepEqual(rotated.user, body.user);
      assert.equal(rotated.tenantCode, code);
      assert.equal(rotated.remember, true);
      assert.notEqual(rotated.refreshToken, body.refreshToken);
      await request(app).post("/api/auth/native/logout").set(headers(other)).send({ refreshToken: rotated.refreshToken }).expect(401);
      await request(app).post("/api/auth/native/logout").set(headers(code)).send({ refreshToken: rotated.refreshToken }).expect(200);
      await refresh(code, rotated.refreshToken).expect(401);
    });
  }

  it("keeps browser cookies and native credentials on separate channels", async () => {
    const { email } = users.get("PH")!;
    const origin = "https://ph-client-dev.ilovelawyer.com";
    await request(app).post("/api/auth/native/login").set(headers("PH")).set("Origin",origin).send({ email,password }).expect(403);
    await request(app).post("/api/auth/native/login").set("X-Client-App","user").send({ email,password }).expect(400);
    const web = await request(app).post("/api/auth/login").set("X-Client-App","user").set("Origin",origin).send({ email,password }).expect(200);
    assert.equal(web.body.refreshToken, undefined);
    const cookie = (web.headers["set-cookie"] as unknown as string[]).find(v => v.startsWith("refreshToken="))!.split(";")[0];
    const browserRefresh = cookie.slice("refreshToken=".length);
    await refresh("PH",browserRefresh).expect(401);
    await request(app).get("/api/client/cases").set(headers("PH")).set("Authorization",`Bearer ${web.body.accessToken}`).expect(401);
    await request(app).post("/api/auth/refresh").set("X-Client-App","user").set("Origin",origin).set("Cookie",cookie).expect(200);
    const native = await login("PH", email).expect(200);
    await request(app).post("/api/auth/refresh").set("X-Client-App","user").set("Cookie",`refreshToken=${native.body.refreshToken}`).expect(401);
  });
});
