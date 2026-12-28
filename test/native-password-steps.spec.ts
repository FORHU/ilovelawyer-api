/** AuthSvc.resetPasswordNative and updateRequiredPasswordNative (/auth/native/reset-password and
 * /auth/native/update-required-password): the account's market is checked as /auth/native/login
 * checks it, before the password changes, and a success signs nobody in: no session, no last-login,
 * no sign-in audit. No live Postgres: the repos and audit calls are stubbed. */
import { strict as assert } from "node:assert";
import bcrypt from "bcrypt";
import { afterEach, before, beforeEach, describe, it } from "mocha";
import { runWithRequestContext } from "../src/lib/request-context";
import AuthRepo from "../src/repositories/auth.repository";
import AuditSvc from "../src/services/audit.service";
import AuthSvc from "../src/services/auth.service";
import SecurityAuditSvc from "../src/services/security-audit.service";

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

const PASSWORD = "Old-password-1";
const NEW_PASSWORD = "New-password-2";

describe("AuthSvc native password steps", () => {
  let restore: (() => void)[];
  let user: Record<string, any>;
  let site: string | null;
  let changed: string[];
  let sessionsCreated: string[];
  let lastLogins: string[];
  let audit: string[];
  let securityAudit: { action: string; outcome?: string; payload?: unknown }[];

  let passwordHash: string;

  before(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 4);
  });

  beforeEach(() => {
    site = null;
    changed = [];
    sessionsCreated = [];
    lastLogins = [];
    audit = [];
    securityAudit = [];
    user = {
      id: "client-1",
      email: "client@example.com",
      name: "Client",
      role: "USER",
      password: passwordHash,
      provider: null,
      googleId: null,
      isEmailVerified: true,
      mustChangePassword: true,
      approvalStatus: "ACTIVE",
      deletionRequestedAt: null,
    };
    restore = [
      stash(AuthRepo, [
        "findByEmail",
        "findById",
        "findSiteCode",
        "findUserByResetToken",
        "consumeResetToken",
        "updatePasswordAndClearMustChange",
        "deleteSessionsByUserId",
        "createSession",
        "updateLastLogin",
      ]),
      stash(AuditSvc, ["record"]),
      stash(SecurityAuditSvc, ["record", "recordFailure"]),
    ];
    (AuthRepo as any).findByEmail = async (email: string) => (email === user.email ? { ...user } : null);
    (AuthRepo as any).findById = async (id: string) => ({ ...user, id });
    (AuthRepo as any).findSiteCode = async () => site;
    (AuthRepo as any).findUserByResetToken = async (token: string) => (token === "reset-token" ? { id: user.id, role: user.role } : null);
    (AuthRepo as any).consumeResetToken = async () => {
      changed.push("reset");
      return user.id;
    };
    (AuthRepo as any).updatePasswordAndClearMustChange = async () => void changed.push("required_update");
    (AuthRepo as any).deleteSessionsByUserId = async () => {};
    (AuthRepo as any).createSession = async (id: string) => void sessionsCreated.push(id);
    (AuthRepo as any).updateLastLogin = async (id: string) => void lastLogins.push(id);
    (AuditSvc as any).record = async (e: { action: string }) => void audit.push(e.action);
    (SecurityAuditSvc as any).record = async (e: any) => void securityAudit.push(e);
    (SecurityAuditSvc as any).recordFailure = async (e: any) => void securityAudit.push({ ...e, outcome: "FAILURE" });
  });

  afterEach(() => restore.forEach((r) => r()));

  function expectNoSignIn() {
    assert.deepEqual(sessionsCreated, []);
    assert.deepEqual(lastLogins, []);
    assert.ok(!audit.some((a) => /login/i.test(a)), `audit: ${audit.join(", ")}`);
    assert.ok(!securityAudit.some((e) => e.action === "auth.login"), "no auth.login row");
  }

  describe("updateRequiredPasswordNative", () => {
    it("changes the password without signing in", async () => {
      await asClientApp(() => AuthSvc.updateRequiredPasswordNative(user.email, PASSWORD, NEW_PASSWORD, "UK"));
      assert.deepEqual(changed, ["required_update"]);
      expectNoSignIn();
      assert.ok(securityAudit.some((e) => e.action === "auth.password_changed"));
    });

    it("treats an account with no site as the default market, as native login does", async () => {
      await assert.rejects(
        asClientApp(() => AuthSvc.updateRequiredPasswordNative(user.email, PASSWORD, NEW_PASSWORD, "KR")),
        (err: any) => err.code === "WRONG_SITE",
      );
      assert.deepEqual(changed, []);
    });

    it("refuses another market's account before changing anything, and records the failure", async () => {
      site = "KR";
      await assert.rejects(
        asClientApp(() => AuthSvc.updateRequiredPasswordNative(user.email, PASSWORD, NEW_PASSWORD, "PH")),
        (err: any) => err.code === "WRONG_SITE",
      );
      assert.deepEqual(changed, []);
      assert.deepEqual(securityAudit.map((e) => [e.action, e.outcome]), [["auth.login", "FAILURE"]]);
    });
  });

  describe("resetPasswordNative", () => {
    it("changes the password without signing in", async () => {
      site = "PH";
      await asClientApp(() => AuthSvc.resetPasswordNative("reset-token", NEW_PASSWORD, "PH"));
      assert.deepEqual(changed, ["reset"]);
      expectNoSignIn();
      assert.ok(securityAudit.some((e) => e.action === "auth.password_reset"));
    });

    it("refuses another market's account before the token is spent", async () => {
      site = "KR";
      await assert.rejects(
        asClientApp(() => AuthSvc.resetPasswordNative("reset-token", NEW_PASSWORD, "UK")),
        (err: any) => err.code === "WRONG_SITE",
      );
      assert.deepEqual(changed, []);
    });
  });
});

describe("AuthSvc.login — unverified email", () => {
  let restore: (() => void)[];

  beforeEach(async () => {
    const hash = await bcrypt.hash(PASSWORD, 4);
    restore = [stash(AuthRepo, ["findByEmail"]), stash(SecurityAuditSvc, ["record", "recordFailure"])];
    (AuthRepo as any).findByEmail = async () => ({
      id: "client-1",
      email: "client@example.com",
      role: "USER",
      password: hash,
      provider: null,
      googleId: null,
      isEmailVerified: false,
      mustChangePassword: false,
    });
    (SecurityAuditSvc as any).record = async () => {};
    (SecurityAuditSvc as any).recordFailure = async () => {};
  });

  afterEach(() => restore.forEach((r) => r()));

  it("answers 403 with the EMAIL_NOT_VERIFIED code", async () => {
    await assert.rejects(
      asClientApp(() => AuthSvc.login("client@example.com", PASSWORD, false, null, undefined, "UK")),
      (err: any) => err.statusCode === 403 && err.code === "EMAIL_NOT_VERIFIED",
    );
  });
});
