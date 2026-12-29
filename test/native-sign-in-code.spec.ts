/** B3: the client app's sign-in by email code (/auth/native/sign-in-code and /verify). The request
 * answers the same whatever the address; the code signs in to the app's market like a native
 * password login, once, and five wrong tries spend it. No live Postgres: the repos, mailer and
 * template are stubbed. */
import { strict as assert } from "node:assert";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { afterEach, beforeEach, describe, it } from "mocha";
import { requestContextMiddleware, runWithRequestContext } from "../src/lib/request-context";
import errorHandler from "../src/middleware/error-handler.middleware";
import auth from "../src/routes/auth.route";
import AuthRepo from "../src/repositories/auth.repository";
import AuditSvc from "../src/services/audit.service";
import AuthSvc from "../src/services/auth.service";
import SecurityAuditSvc from "../src/services/security-audit.service";
import * as mailerModule from "../src/utils/mailer";
import * as templateModule from "../src/utils/template";

function stash<T extends object>(target: T, keys: string[]) {
  const saved = keys.map((k) => [k, (target as any)[k]] as const);
  return () => saved.forEach(([k, v]) => ((target as any)[k] = v));
}

const asClientApp = <T>(fn: () => Promise<T>) =>
  runWithRequestContext(
    { requestId: "t", ip: null, userAgent: null, userId: () => null, organizationId: () => null, tenantCode: () => null, clientApp: "user" },
    fn,
  );

const GENERIC = { message: "If the email can sign in here, a code will be sent" };

describe("Sign-in by email code (B3)", () => {
  let restore: (() => void)[];
  let user: Record<string, any> | null;
  let site: string | null;
  let sent: { template: string; vars: Record<string, string>; to: string }[];
  let sessions: string[];
  let audits: any[];

  beforeEach(() => {
    sent = [];
    sessions = [];
    audits = [];
    site = "UK";
    user = {
      id: "client-1", email: "client@example.com", name: "Client", role: "USER", provider: null, isEmailVerified: true,
      signInCodeHash: null, signInCodeExpiry: null, signInCodeAttempts: 0, signInCodeSentAt: null, deletionRequestedAt: null,
    };
    let lastTemplate = { name: "", vars: {} as Record<string, string> };
    restore = [
      stash(AuthRepo, ["findByEmail", "findById", "findSiteCode", "setSignInCode", "markSignInCodeSent", "incrementSignInCodeAttempts", "clearSignInCode", "updateLastLogin", "createSession"]),
      stash(AuditSvc, ["record"]),
      stash(SecurityAuditSvc, ["record"]),
      stash(mailerModule as any, ["sendEmail"]),
      stash(templateModule as any, ["renderTemplate"]),
    ];
    (AuthRepo as any).findByEmail = async (email: string) => (user && email === user.email ? { ...user } : null);
    (AuthRepo as any).findById = async (id: string) => ({ ...user, id });
    (AuthRepo as any).findSiteCode = async () => site;
    (AuthRepo as any).setSignInCode = async (_id: string, hash: string, expiresAt: Date) => {
      Object.assign(user!, { signInCodeHash: hash, signInCodeExpiry: expiresAt, signInCodeAttempts: 0, signInCodeSentAt: new Date() });
    };
    (AuthRepo as any).markSignInCodeSent = async () => { user!.signInCodeSentAt = new Date(); };
    (AuthRepo as any).incrementSignInCodeAttempts = async () => { user!.signInCodeAttempts += 1; };
    (AuthRepo as any).clearSignInCode = async () => { Object.assign(user!, { signInCodeHash: null, signInCodeExpiry: null, signInCodeAttempts: 0 }); };
    (AuthRepo as any).updateLastLogin = async () => {};
    (AuthRepo as any).createSession = async (_id: string, refreshToken: string) => { sessions.push(refreshToken); };
    (AuditSvc as any).record = async () => {};
    (SecurityAuditSvc as any).record = async (row: unknown) => { audits.push(row); };
    (templateModule as any).renderTemplate = async (name: string, vars: Record<string, string>) => {
      lastTemplate = { name, vars };
      return name;
    };
    (mailerModule as any).sendEmail = async ({ to }: { to: string }) => { sent.push({ template: lastTemplate.name, vars: lastTemplate.vars, to }); };
  });

  afterEach(() => restore.forEach((r) => r()));

  /** Asks for a code and returns the one emailed. */
  async function emailedCode(): Promise<string> {
    assert.deepEqual(await AuthSvc.requestSignInCode(user!.email, "UK"), GENERIC);
    const code = sent.at(-1)?.vars.code;
    assert.match(code ?? "", /^[0-9]{6}$/);
    return code!;
  }

  describe("asking for a code", () => {
    it("emails a six-digit code to a verified client account, keeping only its hash", async () => {
      const code = await emailedCode();
      assert.deepEqual(sent.map((m) => [m.template, m.to]), [["sign-in-code", "client@example.com"]]);
      assert.notEqual(user!.signInCodeHash, code);
      assert.equal(user!.signInCodeHash, AuthSvc.signInCodeHash("client-1", code));
      assert.equal(audits[0].action, "auth.sign_in_code_requested");
    });

    it("answers the same and sends nothing for an unknown, unverified, lawyer or other-market account", async () => {
      const ask = () => AuthSvc.requestSignInCode("client@example.com", "UK");
      user = null;
      assert.deepEqual(await ask(), GENERIC);
      user = { id: "u", email: "client@example.com", role: "USER", isEmailVerified: false };
      assert.deepEqual(await ask(), GENERIC);
      user = { id: "u", email: "client@example.com", role: "LAWYER", isEmailVerified: true };
      assert.deepEqual(await ask(), GENERIC);
      user = { id: "u", email: "client@example.com", role: "USER", isEmailVerified: true };
      site = "KR";
      assert.deepEqual(await ask(), GENERIC);
      assert.deepEqual(sent, []);
    });

    it("sends at most one email a minute", async () => {
      await emailedCode();
      assert.deepEqual(await AuthSvc.requestSignInCode(user!.email, "UK"), GENERIC);
      assert.equal(sent.length, 1);
    });

    it("tells a Google account to use Continue with Google, as a reset does", async () => {
      user!.provider = "google";
      assert.deepEqual(await AuthSvc.requestSignInCode(user!.email, "UK"), GENERIC);
      assert.deepEqual(sent.map((m) => m.template), ["google-sign-in"]);
      assert.equal(user!.signInCodeHash, null);
    });
  });

  describe("signing in with it", () => {
    it("signs in to the app's market with a native session, kept as asked, and spends the code", async () => {
      const code = await emailedCode();
      const result = await asClientApp(() => AuthSvc.verifySignInCode(user!.email, code, "UK", true));
      assert.deepEqual(sessions, [result.refreshToken]);
      const refresh = jwt.decode(result.refreshToken) as jwt.JwtPayload;
      assert.equal(refresh.nativeTenant, "UK");
      assert.equal(refresh.remember, true);
      assert.equal(user!.signInCodeHash, null);
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, code, "UK", true)), (err: any) => err.code === "SIGN_IN_CODE_INVALID");
    });

    it("refuses a wrong or expired code the same way, and no code at all", async () => {
      const code = await emailedCode();
      const wrong = code === "000000" ? "111111" : "000000";
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, wrong, "UK", false)), (err: any) => err.statusCode === 400 && err.code === "SIGN_IN_CODE_INVALID");
      user!.signInCodeExpiry = new Date(Date.now() - 1000);
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, code, "UK", false)), (err: any) => err.code === "SIGN_IN_CODE_INVALID");
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode("nobody@example.com", code, "UK", false)), (err: any) => err.code === "SIGN_IN_CODE_INVALID");
      assert.deepEqual(sessions, []);
    });

    it("spends the code after five wrong tries, even if the sixth is right", async () => {
      const code = await emailedCode();
      const wrong = code === "000000" ? "111111" : "000000";
      for (let i = 0; i < 5; i++) await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, wrong, "UK", false)));
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, code, "UK", false)), (err: any) => err.code === "SIGN_IN_CODE_LOCKED");
      assert.equal(user!.signInCodeHash, null);
      assert.deepEqual(sessions, []);
    });

    it("refuses a code typed into another market's app", async () => {
      const code = await emailedCode();
      await assert.rejects(asClientApp(() => AuthSvc.verifySignInCode(user!.email, code, "PH", false)), (err: any) => err.code === "WRONG_SITE");
      assert.deepEqual(sessions, []);
    });
  });

  describe("routes", () => {
    const app = express();
    app.use(express.json());
    app.use(requestContextMiddleware);
    app.use("/api/auth", auth);
    app.use(errorHandler);
    const native = { "X-Client-App": "user", "X-Client-Tenant": "UK" };
    let calls: unknown[][];

    beforeEach(() => {
      calls = [];
      restore.push(stash(AuthSvc, ["requestSignInCode", "verifySignInCode"]));
      (AuthSvc as any).requestSignInCode = async (...args: unknown[]) => { calls.push(args); return GENERIC; };
      (AuthSvc as any).verifySignInCode = async (...args: unknown[]) => {
        calls.push(args);
        return { user: { id: "client-1" }, accessToken: "a", refreshToken: "r" };
      };
    });

    it("POST /auth/native/sign-in-code answers generically, for the app's market", async () => {
      const res = await request(app).post("/api/auth/native/sign-in-code").set(native).send({ email: "client@example.com" }).expect(200);
      assert.deepEqual(res.body, GENERIC);
      assert.deepEqual(calls, [["client@example.com", "UK"]]);
      await request(app).post("/api/auth/native/sign-in-code").set(native).send({ email: "not an email" }).expect(400);
    });

    it("POST /auth/native/sign-in-code/verify returns a native session, not remembered unless asked", async () => {
      const res = await request(app).post("/api/auth/native/sign-in-code/verify").set(native).send({ email: "client@example.com", code: "123456" }).expect(200);
      assert.deepEqual(res.body, { user: { id: "client-1", role: "USER" }, tenantCode: "UK", remember: false, accessToken: "a", refreshToken: "r" });
      await request(app).post("/api/auth/native/sign-in-code/verify").set(native).send({ email: "client@example.com", code: "123456", remember: true }).expect(200);
      assert.deepEqual(calls.map((c) => c[3]), [false, true]);
      await request(app).post("/api/auth/native/sign-in-code/verify").set(native).send({ email: "client@example.com", code: "12345a" }).expect(400);
    });
  });
});
