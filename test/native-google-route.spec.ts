/** /auth/native/google and /auth/native/google/link: the native client's request rules and the
 * session shape the Android/iOS app reads. AuthSvc is stubbed; its Google rules are covered in
 * auth-google.spec.ts ("native app (nativeTenant)"). */
import { strict as assert } from "node:assert";
import express from "express";
import { afterEach, beforeEach, describe, it } from "mocha";
import request from "supertest";
import { requestContextMiddleware } from "../src/lib/request-context";
import errorHandler from "../src/middleware/error-handler.middleware";
import auth from "../src/routes/auth.route";
import AuthSvc from "../src/services/auth.service";
import HttpError from "../src/utils/http-error";

const app = express();
app.use(express.json(), requestContextMiddleware);
app.use("/api/auth", auth);
app.use(errorHandler);
const native = { "X-Client-App": "user", "X-Client-Tenant": "KR" };

describe("native Google routes", () => {
  const real = { login: AuthSvc.loginWithGoogle, link: AuthSvc.linkGoogle };
  let calls: unknown[][];
  const session = (isNewAccount: boolean) => ({
    user: { id: "u-1", email: "jane@example.com" },
    accessToken: "access",
    refreshToken: "refresh",
    deletionCancelled: false,
    isNewAccount,
    caseLawyerInvite: null,
  });

  beforeEach(() => {
    calls = [];
    (AuthSvc as any).loginWithGoogle = async (...args: unknown[]) => {
      calls.push(args);
      return session(true);
    };
    (AuthSvc as any).linkGoogle = async (...args: unknown[]) => {
      calls.push(args);
      return session(false);
    };
  });

  afterEach(() => {
    (AuthSvc as any).loginWithGoogle = real.login;
    (AuthSvc as any).linkGoogle = real.link;
  });

  it("signs in with the app's market and returns the native session, without a cookie", async () => {
    const res = await request(app)
      .post("/api/auth/native/google")
      .set(native)
      .send({ idToken: "id", remember: true, acceptedTerms: true, confirmedAdult: true })
      .expect(200);
    assert.deepEqual(calls, [["id", true, "KR", true, undefined, true, "KR"]]);
    assert.deepEqual(res.body, {
      user: { id: "u-1", role: "USER" },
      tenantCode: "KR",
      remember: true,
      accessToken: "access",
      refreshToken: "refresh",
      isNewAccount: true,
    });
    assert.equal(res.headers["set-cookie"], undefined);
    assert.equal(res.headers["cache-control"], "no-store");
  });

  it("links with the account password and binds the session to the market", async () => {
    const res = await request(app)
      .post("/api/auth/native/google/link")
      .set(native)
      .send({ idToken: "id", password: "pw", remember: false })
      .expect(200);
    assert.deepEqual(calls, [["id", "pw", false, "KR", "KR"]]);
    assert.equal(res.body.tenantCode, "KR");
    assert.equal(res.body.remember, false);
  });

  it("refuses browsers, a missing market, a case invite and loose types", async () => {
    await request(app).post("/api/auth/native/google").set({ ...native, Origin: "https://example.com" }).send({ idToken: "id" }).expect(403);
    await request(app).post("/api/auth/native/google").set({ "X-Client-App": "user" }).send({ idToken: "id" }).expect(400);
    await request(app)
      .post("/api/auth/native/google")
      .set(native)
      .send({ idToken: "id", caseInviteToken: "1b4e28ba-2fa1-11d2-883f-0016d3cca427" })
      .expect(400);
    await request(app).post("/api/auth/native/google").set(native).send({ idToken: "id", remember: "true" }).expect(400);
    await request(app).post("/api/auth/native/google/link").set(native).send({ idToken: "id" }).expect(400);
    assert.deepEqual(calls, []);
  });

  it("passes the service's link-required code and email through", async () => {
    (AuthSvc as any).loginWithGoogle = async () => {
      throw new HttpError("Email already registered", 409, "GOOGLE_LINK_REQUIRED", { email: "jane@example.com" });
    };
    const res = await request(app).post("/api/auth/native/google").set(native).send({ idToken: "id", remember: false }).expect(409);
    assert.equal(res.body.code, "GOOGLE_LINK_REQUIRED");
    assert.equal(res.body.email, "jane@example.com");
  });
});
