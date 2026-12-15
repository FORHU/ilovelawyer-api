/** The native app's account steps (/auth/native/signup, send-otp, verify-otp, forgot-password,
 * reset-password, update-required-password): the market comes from X-Client-Tenant, and no
 * session is left behind. AuthSvc and the session delete are stubbed. */
import { strict as assert } from "node:assert";
import express from "express";
import { afterEach, beforeEach, describe, it } from "mocha";
import request from "supertest";
import { requestContextMiddleware } from "../src/lib/request-context";
import errorHandler from "../src/middleware/error-handler.middleware";
import AuthRepo from "../src/repositories/auth.repository";
import auth from "../src/routes/auth.route";
import AuthSvc from "../src/services/auth.service";

const app = express();
app.use(express.json(), requestContextMiddleware);
app.use("/api/auth", auth);
app.use(errorHandler);
const native = (tenant: string) => ({ "X-Client-App": "user", "X-Client-Tenant": tenant });
const keys = ["signup", "sendOtp", "verifyOtp", "forgotPassword", "validateResetToken", "resetPassword", "updateRequiredPassword"] as const;

describe("native account routes", () => {
  const real = Object.fromEntries(keys.map((k) => [k, (AuthSvc as any)[k]]));
  const realDelete = AuthRepo.deleteByRefreshToken;
  let calls: [string, unknown[]][];
  let deleted: string[];

  beforeEach(() => {
    calls = [];
    deleted = [];
    for (const k of keys) {
      (AuthSvc as any)[k] = async (...args: unknown[]) => {
        calls.push([k, args]);
        return k === "validateResetToken" ? true : { refreshToken: `web-${k}`, accessToken: "a", message: "ok" };
      };
    }
    (AuthRepo as any).deleteByRefreshToken = async (token: string) => {
      deleted.push(token);
    };
  });

  afterEach(() => {
    for (const k of keys) (AuthSvc as any)[k] = real[k];
    (AuthRepo as any).deleteByRefreshToken = realDelete;
  });

  it("creates the account on the app's market, with the KR 18+ choice", async () => {
    await request(app)
      .post("/api/auth/native/signup")
      .set(native("KR"))
      .send({ name: "Kim", username: "kim.1", email: "kim@example.com", password: "Fixture-Pass-123!", acceptedTerms: true, confirmedAdult: true })
      .expect(201);
    assert.deepEqual(calls, [["signup", ["kim.1", "kim@example.com", "Fixture-Pass-123!", "Kim", "KR", true, true]]]);
  });

  it("verifies the email, password reset and forced update without leaving a session or a cookie", async () => {
    const verified = await request(app).post("/api/auth/native/verify-otp").set(native("PH")).send({ email: "a@example.com", code: "123456" }).expect(200);
    assert.deepEqual(verified.body, { verified: true });
    assert.equal(verified.headers["set-cookie"], undefined);
    const reset = await request(app).post("/api/auth/native/reset-password").set(native("UK")).send({ token: "t", password: "Fixture-Pass-123!" }).expect(200);
    assert.equal(reset.body.accessToken, undefined);
    await request(app)
      .post("/api/auth/native/update-required-password")
      .set(native("UK"))
      .send({ email: "a@example.com", currentPassword: "old", newPassword: "Fixture-Pass-123!", remember: false })
      .expect(200);
    assert.deepEqual(deleted, ["web-verifyOtp", "web-resetPassword", "web-updateRequiredPassword"]);
    assert.deepEqual(calls.find(([k]) => k === "updateRequiredPassword")![1], ["a@example.com", "old", "Fixture-Pass-123!", false, "UK"]);
  });

  it("sends codes and reset emails, and checks a reset token", async () => {
    await request(app).post("/api/auth/native/send-otp").set(native("UK")).send({ email: "a@example.com" }).expect(200);
    await request(app).post("/api/auth/native/forgot-password").set(native("UK")).send({ email: "a@example.com" }).expect(200);
    const valid = await request(app).get("/api/auth/native/reset-password/validate?token=t").set(native("UK")).expect(200);
    assert.deepEqual(valid.body, { valid: true });
    assert.deepEqual(calls.find(([k]) => k === "forgotPassword")![1], ["a@example.com", null]);
  });

  it("refuses browsers, a missing market and bad input", async () => {
    await request(app).post("/api/auth/native/send-otp").set({ ...native("UK"), Origin: "https://example.com" }).send({ email: "a@example.com" }).expect(403);
    await request(app).post("/api/auth/native/send-otp").set({ "X-Client-App": "user" }).send({ email: "a@example.com" }).expect(400);
    await request(app).post("/api/auth/native/signup").set(native("UK")).send({ email: "a@example.com", password: "weak" }).expect(400);
    await request(app)
      .post("/api/auth/native/verify-otp")
      .set(native("UK"))
      .send({ email: "a@example.com", code: "123456", caseInviteToken: "1b4e28ba-2fa1-11d2-883f-0016d3cca427" })
      .expect(400);
    assert.deepEqual(calls, []);
  });
});
