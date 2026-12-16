/** AuthSvc.verifyOtp from the native app (/auth/native/verify-otp): the sign-up code signs in with a
 * native session bound to the app's market, and a code typed into another market's app is refused
 * before the email is marked verified. No live Postgres: the repos and audit calls are stubbed. */
import { strict as assert } from "node:assert";
import jwt from "jsonwebtoken";
import { afterEach, beforeEach, describe, it } from "mocha";
import { runWithRequestContext } from "../src/lib/request-context";
import AuthRepo from "../src/repositories/auth.repository";
import AuditSvc from "../src/services/audit.service";
import AuthSvc from "../src/services/auth.service";

function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

/** As the client app sends it (X-Client-App: user). */
const asClientApp = <T>(fn: () => Promise<T>) =>
  runWithRequestContext(
    { requestId: "t", ip: null, userAgent: null, userId: () => null, organizationId: () => null, tenantCode: () => null, clientApp: "user" },
    fn,
  );

describe("AuthSvc.verifyOtp — native app", () => {
  let restore: (() => void)[];
  let user: Record<string, any>;
  let site: string | null;
  let sessions: string[];

  beforeEach(() => {
    sessions = [];
    site = "PH";
    user = {
      id: "client-1",
      email: "client@example.com",
      name: "Client",
      role: "USER",
      isEmailVerified: false,
      approvalStatus: "ACTIVE",
      emailVerificationCode: "123456",
      emailVerificationExpiry: new Date(Date.now() + 60_000),
      emailVerificationAttempts: 0,
    };
    restore = [
      stash(AuthRepo, ["findByEmail", "findById", "findSiteCode", "markEmailVerified", "updateLastLogin", "createSession"]),
      stash(AuthSvc, ["autoApproveIfEnabled"]),
      stash(AuditSvc, ["record"]),
    ];
    (AuthRepo as any).findByEmail = async (email: string) => (email === user.email ? { ...user } : null);
    (AuthRepo as any).findById = async (id: string) => ({ ...user, id });
    (AuthRepo as any).findSiteCode = async () => site;
    (AuthRepo as any).markEmailVerified = async () => {
      user.isEmailVerified = true;
    };
    (AuthRepo as any).updateLastLogin = async () => {};
    (AuthRepo as any).createSession = async (_id: string, refreshToken: string) => {
      sessions.push(refreshToken);
    };
    (AuthSvc as any).autoApproveIfEnabled = async () => false;
    (AuditSvc as any).record = async () => {};
  });

  afterEach(() => restore.forEach((r) => r()));

  it("signs in with a native session on the app's market, kept as asked", async () => {
    const result = await asClientApp(() => AuthSvc.verifyOtp(user.email, "123456", undefined, "PH", false));
    assert.equal(user.isEmailVerified, true);
    assert.deepEqual(sessions, [result.refreshToken]);
    const refresh = jwt.decode(result.refreshToken) as jwt.JwtPayload;
    assert.equal(refresh.nativeTenant, "PH");
    assert.equal(refresh.remember, false);
    const access = jwt.decode(result.accessToken) as jwt.JwtPayload;
    assert.equal(access.nativeTenant, "PH");
    assert.equal(access.exp! - access.iat!, 15 * 60);
  });

  it("refuses a code typed into another market's app, before verifying the email", async () => {
    await assert.rejects(asClientApp(() => AuthSvc.verifyOtp(user.email, "123456", undefined, "KR")), (err: any) => err.code === "WRONG_SITE");
    assert.equal(user.isEmailVerified, false);
    assert.deepEqual(sessions, []);
  });

  it("keeps the web's session unbound and remembered", async () => {
    const result = await asClientApp(() => AuthSvc.verifyOtp(user.email, "123456"));
    const refresh = jwt.decode(result.refreshToken) as jwt.JwtPayload;
    assert.equal(refresh.nativeTenant, undefined);
    assert.equal(refresh.remember, true);
  });
});
