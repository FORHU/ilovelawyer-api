/** A platform admin's invitation to a lawyer (LawyerInviteSvc, docs/adr/0023): the admin routes, the
 * sign-up page's public lookup, the claim at email verification (approved, solo, held until the
 * application is in), and the first application verified on submission with the invite's free trial.
 * Against the real local Postgres; email, the case activity feed and the security audit log are
 * stubbed. Every row it makes carries the spec's tag and is deleted afterwards. */
import { expect } from "chai";
import { describe, it, before, after, beforeEach, afterEach } from "mocha";
import crypto from "crypto";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import loginToken from "../src/utils/loginToken";
import AuthSvc from "../src/services/auth.service";
import AuthRepo from "../src/repositories/auth.repository";
import AuditSvc from "../src/services/audit.service";
import SecurityAuditSvc from "../src/services/security-audit.service";
import LawyerInviteSvc, { toAdminLawyerInvite } from "../src/services/lawyer-invite.service";
import { formatDateTime } from "../src/services/plan-trial.service";
import LawyerInviteRepo from "../src/repositories/lawyer-invite.repository";
import LawyerProfileSvc, { type RegistrationPatch } from "../src/services/lawyer-profile.service";
import LawyerVerificationSvc from "../src/services/lawyer-verification.service";
import PlanGateSvc from "../src/services/plan-gate.service";
import AccountLimitsSvc from "../src/services/account-limits.service";
import * as mailer from "../src/utils/mailer";
import { DAY_MS } from "../src/constants/plan-trial.constants";
import { LAWYER_INVITE_BULK_MAX } from "../src/constants/lawyer-invite.constants";
import type { LawyerCountry } from "../src/constants/lawyer-application.constants";

const SITES: LawyerCountry[] = ["UK", "PH", "KR"];
const OTP = "246810";

async function errorOf(promise: Promise<unknown>): Promise<{ status?: number; code?: string } | undefined> {
  try {
    await promise;
    return undefined;
  } catch (err: any) {
    return { status: err.statusCode, code: err.code };
  }
}

describe("Admin lawyer invites", function () {
  this.timeout(60000);
  const tag = crypto.randomUUID().slice(0, 8);
  const adminId = crypto.randomUUID();
  const userIds: string[] = [];
  const tenantIds = new Map<LawyerCountry, string>();
  const areaIds = new Map<LawyerCountry, string>();
  let emails: { to: string; subject: string; text?: string }[];
  let audits: { action: string; actorId?: string | null; targetId?: string; payload?: Record<string, unknown> }[];
  let restore: (() => void)[];
  let counter = 0;

  const auth = () => ({ Authorization: `Bearer ${loginToken(adminId, false).accessToken}` });
  const address = (name = "lawyer") => `lawyer-invite-spec-${tag}-${name}-${++counter}@example.com`;
  const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
  /** The token in the last invite email sent to `to`. */
  const tokenSentTo = (to: string) => {
    const mail = [...emails].reverse().find((m) => m.to === to && m.subject === "You're invited to ilovelawyer");
    const match = mail?.text?.match(/lawyerInvite=([A-Za-z0-9_-]+)/);
    if (!match) throw new Error(`No invite email to ${to}`);
    return match[1];
  };
  const invite = (email: string, site: LawyerCountry = "UK", trialDays?: number) =>
    LawyerInviteSvc.create({ email, site, ...(trialDays ? { trialDays } : {}) }, adminId);

  /** A password sign-up on `site` up to its emailed code, then the code entered: AuthSvc.verifyOtp,
   * the moment the invite is claimed. */
  async function signUp(email: string, site: LawyerCountry) {
    const id = crypto.randomUUID();
    userIds.push(id);
    await prisma.user.create({
      data: {
        id,
        email,
        username: `lawyer-invite-spec-${tag}-${counter}-${id.slice(0, 6)}`,
        role: "LAWYER",
        tenantId: tenantIds.get(site)!,
        verifyBeforePlan: AuthSvc.verifiesBeforePlan("LAWYER", site),
        emailVerificationCode: OTP,
        emailVerificationExpiry: new Date(Date.now() + 10 * 60 * 1000),
      },
    });
    await AuthSvc.verifyOtp(email, OTP);
    return id;
  }

  const registration = (site: LawyerCountry): RegistrationPatch => {
    const number = String(crypto.randomInt(100000, 999999));
    if (site === "PH") return { country: "PH", rollNumber: number, ibpChapter: "Makati City" };
    if (site === "KR") return { country: "KR", registrationNumber: number, localBar: "SEOUL" };
    return { country: "UK", regulator: "SRA", registrationNumber: number, qualifiedJurisdictions: ["England and Wales"] };
  };
  const submit = (userId: string, site: LawyerCountry) =>
    LawyerProfileSvc.update(userId, { registration: registration(site), practiceAreaIds: [areaIds.get(site)!] });

  const userOf = (id: string) =>
    prisma.user.findUniqueOrThrow({
      where: { id },
      select: { approvalStatus: true, soloChosenAt: true, verifyBeforePlan: true, planTrialEndsAt: true, planChosenAt: true },
    });
  const profileOf = (id: string) =>
    prisma.lawyerClientProfile.findUniqueOrThrow({ where: { userId: id }, select: { verificationStatus: true, firstVerifiedAt: true, verifiedAt: true } });

  before(async () => {
    for (const site of SITES) {
      const tenant = await prisma.tenant.findUniqueOrThrow({ where: { code: site }, select: { id: true } });
      tenantIds.set(site, tenant.id);
      const area = await prisma.practiceArea.findFirstOrThrow({ where: { country: site, isActive: true }, select: { id: true } });
      areaIds.set(site, area.id);
    }
    await prisma.user.create({ data: { id: adminId, username: `lawyer-invite-spec-admin-${tag}`, email: `lawyer-invite-spec-${tag}-admin@example.com`, name: "Ada Admin", role: "ADMIN" } });
  });

  beforeEach(() => {
    emails = [];
    audits = [];
    const sendEmail = mailer.sendEmail;
    const record = SecurityAuditSvc.record;
    const auditRecord = AuditSvc.record;
    (mailer as any).sendEmail = async (mail: { to: string; subject: string; text?: string }) => (emails.push(mail), "sent");
    (SecurityAuditSvc as any).record = async (event: any) => void audits.push(event);
    (AuditSvc as any).record = async () => undefined;
    restore = [
      () => ((mailer as any).sendEmail = sendEmail),
      () => ((SecurityAuditSvc as any).record = record),
      () => ((AuditSvc as any).record = auditRecord),
    ];
  });
  afterEach(() => restore.forEach((r) => r()));

  after(async () => {
    await prisma.lawyerInvite.deleteMany({ where: { email: { startsWith: `lawyer-invite-spec-${tag}-` } } });
    await prisma.organizationEmailInvite.deleteMany({ where: { email: { startsWith: `lawyer-invite-spec-${tag}-` } } });
    await prisma.notification.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.llmUsage.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: [...userIds, adminId] } } });
  });

  describe("the admin's routes", () => {
    it("creates an invite for 30 days by default, emails the link on its site, and keeps only the token's hash", async () => {
      const email = address();
      const res = await request(app).post("/api/admin/lawyer-invites").set(auth()).send({ email: email.toUpperCase(), site: "UK" }).expect(201);
      expect(res.body).to.include({ email, site: "UK", trialDays: 30, status: "PENDING", emailSent: true });
      expect(res.body.invitedBy).to.deep.equal({ id: adminId, name: "Ada Admin" });
      expect(JSON.stringify(res.body)).not.to.match(/token/i);

      const token = tokenSentTo(email);
      const row = await prisma.lawyerInvite.findUniqueOrThrow({ where: { id: res.body.id } });
      expect(row.tokenHash).to.equal(hash(token));
      expect(row.expiresAt.getTime() - row.createdAt.getTime()).to.be.closeTo(14 * DAY_MS, 5000);
      expect(audits.map((a) => a.action)).to.deep.equal(["admin.lawyer_invite.created"]);
    });

    it("takes the admin's trial length, from 1 to 365 days", async () => {
      const res = await request(app).post("/api/admin/lawyer-invites").set(auth()).send({ email: address(), site: "PH", trialDays: 45 }).expect(201);
      expect(res.body.trialDays).to.equal(45);
      for (const trialDays of [0, 366, 1.5, "30"]) {
        await request(app).post("/api/admin/lawyer-invites").set(auth()).send({ email: address(), site: "PH", trialDays }).expect(400);
      }
    });

    it("refuses an address that already has an account, or that a firm has invited", async () => {
      const taken = address("taken");
      userIds.push((await prisma.user.create({ data: { email: taken, username: `lawyer-invite-spec-${tag}-taken`, role: "USER" } })).id);
      expect(await errorOf(invite(taken))).to.deep.equal({ status: 409, code: "EMAIL_HAS_ACCOUNT" });

      const firmInvited = address("firm");
      const firm = await prisma.organization.create({ data: { name: `Firm ${tag}`, slug: `lawyer-invite-spec-${tag}`, createdById: adminId, tenantId: tenantIds.get("UK")! } });
      await prisma.organizationEmailInvite.create({ data: { organizationId: firm.id, email: firmInvited } });
      expect(await errorOf(invite(firmInvited))).to.deep.equal({ status: 409, code: "EMAIL_HAS_FIRM_INVITE" });
    });

    it("invites several addresses at once, and says per address what happened", async () => {
      const first = address("bulk");
      const second = address("bulk");
      const taken = address("bulk-taken");
      userIds.push((await prisma.user.create({ data: { email: taken, username: `lawyer-invite-spec-${tag}-bulk-taken`, role: "USER" } })).id);

      const res = await request(app)
        .post("/api/admin/tenants/PH/lawyer-invites/bulk")
        .set(auth())
        .send({ emails: [first, ` ${first.toUpperCase()} `, "not-an-email", taken, second], trialDays: 21, note: "Bar dinner" })
        .expect(200);

      expect(res.body).to.include({ invited: 2, failed: 2 });
      expect(res.body.results.map((r: { email: string; status: string; code?: string }) => [r.email, r.status, r.code])).to.deep.equal([
        [first, "invited", undefined],
        ["not-an-email", "failed", "INVALID_EMAIL"],
        [taken, "failed", "EMAIL_HAS_ACCOUNT"],
        [second, "invited", undefined],
      ]);
      expect(res.body.results[0].invite).to.include({ email: first, site: "PH", trialDays: 21, note: "Bar dinner", emailSent: true });
      expect(emails.filter((m) => m.subject === "You're invited to ilovelawyer").map((m) => m.to)).to.deep.equal([first, second]);
      expect(audits.filter((a) => a.action === "admin.lawyer_invite.created")).to.have.length(2);

      await request(app).post("/api/admin/tenants/PH/lawyer-invites/bulk").set(auth()).send({ emails: [] }).expect(400);
      await request(app)
        .post("/api/admin/tenants/PH/lawyer-invites/bulk")
        .set(auth())
        .send({ emails: Array.from({ length: LAWYER_INVITE_BULK_MAX + 1 }, (_, i) => `x${i}@example.com`) })
        .expect(400);
      await request(app).post("/api/admin/tenants/PH/lawyer-invites/bulk").set(auth()).send({ emails: [address()], site: "UK" }).expect(400);
    });

    it("takes at most 10 addresses at once, however the request is sent (#78)", async () => {
      expect(LAWYER_INVITE_BULK_MAX).to.equal(10);
      const eleven = Array.from({ length: 11 }, () => address("cap"));
      const res = await request(app).post("/api/admin/tenants/UK/lawyer-invites/bulk").set(auth()).send({ emails: eleven }).expect(400);
      expect(emails).to.deep.equal([]);
      expect(await prisma.lawyerInvite.count({ where: { email: { in: eleven } } })).to.equal(0);
      expect(JSON.stringify(res.body)).to.match(/10/);

      // Repeats are dropped after the count: the list as sent is what's limited.
      await request(app).post("/api/admin/tenants/UK/lawyer-invites/bulk").set(auth()).send({ emails: [...eleven.slice(0, 10), eleven[0]] }).expect(400);

      const ten = await request(app).post("/api/admin/tenants/UK/lawyer-invites/bulk").set(auth()).send({ emails: eleven.slice(0, 10) }).expect(200);
      expect(ten.body).to.include({ invited: 10, failed: 0 });
      expect(emails.filter((m) => m.subject === "You're invited to ilovelawyer")).to.have.length(10);
    });

    it("lets only the newest invite to an address work", async () => {
      const email = address();
      const first = await invite(email);
      const firstToken = tokenSentTo(email);
      await invite(email);
      expect((await prisma.lawyerInvite.findUniqueOrThrow({ where: { id: first.id } })).status).to.equal("REVOKED");
      expect((await LawyerInviteSvc.lookup(firstToken)).status).to.equal("revoked");
      expect((await LawyerInviteSvc.lookup(tokenSentTo(email))).status).to.equal("valid");
    });

    it("resends with a fresh link and a new trial length, and revokes", async () => {
      const email = address();
      const created = await invite(email);
      const oldToken = tokenSentTo(email);
      await prisma.lawyerInvite.update({ where: { id: created.id }, data: { expiresAt: new Date(Date.now() - 1000) } });

      audits = [];
      const res = await request(app).post(`/api/admin/lawyer-invites/${created.id}/resend`).set(auth()).send({ trialDays: 60 }).expect(200);
      expect(res.body).to.include({ status: "PENDING", trialDays: 60, emailSent: true });
      expect(tokenSentTo(email)).not.to.equal(oldToken);
      await request(app).get(`/api/lawyer-invites/${oldToken}`).expect(404);
      expect(audits).to.have.length(1);
      expect(audits[0]).to.include({ action: "admin.lawyer_invite.resent", targetId: created.id });
      expect(audits[0].payload).to.deep.equal({ from: 30, to: 60 });

      await request(app).post(`/api/admin/lawyer-invites/${created.id}/revoke`).set(auth()).send({}).expect(200);
      const again = await request(app).post(`/api/admin/lawyer-invites/${created.id}/revoke`).set(auth()).send({}).expect(409);
      expect(again.body.code).to.equal("INVITE_NOT_PENDING");
      await request(app).post(`/api/admin/lawyer-invites/${created.id}/resend`).set(auth()).send({}).expect(409);
    });

    it("keeps each site's invites to its own tenant namespace", async () => {
      const ph = await invite(address(), "PH");
      const uk = await invite(address(), "UK");
      const list = await request(app).get("/api/admin/tenants/PH/lawyer-invites").set(auth()).query({ limit: 100 }).expect(200);
      const ids = list.body.data.map((i: { id: string }) => i.id);
      expect(ids).to.include(ph.id);
      expect(ids).not.to.include(uk.id);
      await request(app).post(`/api/admin/tenants/PH/lawyer-invites/${uk.id}/revoke`).set(auth()).send({}).expect(404);
      await request(app).post("/api/admin/tenants/PH/lawyer-invites").set(auth()).send({ email: address(), site: "UK" }).expect(400);
      const made = await request(app).post("/api/admin/tenants/KR/lawyer-invites").set(auth()).send({ email: address() }).expect(201);
      expect(made.body.site).to.equal("KR");
    });

    it("lists by status, with expired told apart from pending", async () => {
      const expired = await invite(address(), "KR");
      await prisma.lawyerInvite.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const pending = await invite(address(), "KR");
      const ids = async (status: string) =>
        (await request(app).get("/api/admin/lawyer-invites").set(auth()).query({ site: "KR", status, limit: 100 }).expect(200)).body.data.map((i: { id: string }) => i.id);
      expect(await ids("EXPIRED")).to.include(expired.id).and.not.include(pending.id);
      expect(await ids("PENDING")).to.include(pending.id).and.not.include(expired.id);
    });
  });

  describe("the sign-up page's lookup", () => {
    it("says where the link stands, and the same 404 for a token that never existed", async () => {
      const email = address();
      await invite(email, "KR", 21);
      const token = tokenSentTo(email);
      const res = await request(app).get(`/api/lawyer-invites/${token}`).expect(200);
      expect(res.body).to.deep.equal({ status: "valid", email, site: "KR", siteName: res.body.siteName, trialDays: 21 });
      expect(res.headers["cache-control"]).to.equal("no-store");

      await request(app).get(`/api/lawyer-invites/${crypto.randomBytes(32).toString("base64url")}`).expect(404);
      await signUp(email, "KR");
      expect((await LawyerInviteSvc.lookup(token)).status).to.equal("accepted");
    });
  });

  describe("signing up", () => {
    it("claims the invite when the email is verified: approved, solo, held until the application is in, no trial yet", async () => {
      const email = address();
      const created = await invite(email, "UK");
      audits = [];
      const id = await signUp(email, "UK");

      const user = await userOf(id);
      expect(user.approvalStatus).to.equal("ACTIVE");
      expect(user.soloChosenAt).to.be.an.instanceOf(Date);
      expect(user.verifyBeforePlan).to.equal(true);
      expect(user.planTrialEndsAt).to.equal(null);
      const row = await prisma.lawyerInvite.findUniqueOrThrow({ where: { id: created.id } });
      expect(row).to.include({ status: "ACCEPTED", acceptedById: id });
      expect(await PlanGateSvc.stateOf(id)).to.equal("AWAITING_VERIFICATION");
      expect((await AuthRepo.findById(id))!.invited).to.equal(true);
      expect(audits.map((a) => a.action)).to.include("lawyer_invite.accepted");
    });

    it("holds a PH lawyer too, who is never held otherwise", async () => {
      const email = address();
      await invite(email, "PH");
      const id = await signUp(email, "PH");
      expect((await userOf(id)).verifyBeforePlan).to.equal(true);
      expect(await PlanGateSvc.stateOf(id)).to.equal("AWAITING_VERIFICATION");
    });

    it("claims nothing for another site, another address, or an expired or revoked link", async () => {
      const otherSite = address();
      await invite(otherSite, "UK");
      const expired = address();
      const e = await invite(expired, "UK");
      await prisma.lawyerInvite.update({ where: { id: e.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const revoked = address();
      const r = await invite(revoked, "UK");
      await LawyerInviteSvc.revoke(r.id, adminId);

      for (const [email, site] of [[otherSite, "PH"], [expired, "UK"], [revoked, "UK"], [address("stranger"), "UK"]] as const) {
        const id = await signUp(email, site);
        const user = await userOf(id);
        expect(user.soloChosenAt, email).to.equal(null);
        expect((await AuthRepo.findById(id))!.invited, email).to.equal(false);
      }
      expect((await prisma.lawyerInvite.findMany({ where: { email: { in: [otherSite, expired] } }, select: { status: true } })).map((i) => i.status)).to.deep.equal(["PENDING", "PENDING"]);
    });

    it("is claimed once when two requests claim it at once", async () => {
      const email = address();
      await invite(email, "UK");
      const id = crypto.randomUUID();
      userIds.push(id);
      await prisma.user.create({ data: { id, email, username: `lawyer-invite-spec-${tag}-race`, role: "LAWYER", tenantId: tenantIds.get("UK")! } });
      const results = await Promise.all([1, 2, 3].map(() => LawyerInviteRepo.claim(id, email, tenantIds.get("UK")!, new Date())));
      expect(results.filter(Boolean)).to.have.length(1);
    });
  });

  describe("the application", () => {
    for (const site of SITES) {
      it(`${site}: verified on submission, out of the admin queue, and the invite's trial starts with the plan step skipped`, async () => {
        const email = address();
        const trialDays = site === "PH" ? 45 : 30;
        await invite(email, site, site === "PH" ? 45 : undefined);
        const id = await signUp(email, site);
        emails = [];
        audits = [];
        const before = Date.now();

        const dto = await submit(id, site);
        expect(dto.verification.status).to.equal("VERIFIED");
        const profile = await profileOf(id);
        expect(profile.firstVerifiedAt).to.be.an.instanceOf(Date);
        const user = await userOf(id);
        expect(user.planTrialEndsAt!.getTime() - before).to.be.closeTo(trialDays * DAY_MS, 10_000);
        expect(user.planChosenAt).to.be.an.instanceOf(Date);
        expect(await PlanGateSvc.stateOf(id)).to.equal("OPEN");

        expect(emails.map((m) => m.subject)).to.deep.equal(["Your free trial has started"]);
        expect(audits.filter((a) => a.action === "lawyer.application.auto_verified")).to.have.length(1);

        const queue = await LawyerVerificationSvc.list({ country: site, status: "PENDING", page: 1, limit: 100 });
        expect(queue.data.map((r) => r.userId)).not.to.include(id);
        const verified = await LawyerVerificationSvc.list({ country: site, status: "VERIFIED", page: 1, limit: 100 });
        const row = verified.data.find((r) => r.userId === id);
        expect(row?.invitedBy?.name).to.equal("Ada Admin");
      });
    }

    it("sends a later change to what was checked to an admin, and leaves the trial and the gate as they are", async () => {
      const email = address();
      await invite(email, "UK");
      const id = await signUp(email, "UK");
      await submit(id, "UK");
      const { planTrialEndsAt } = await userOf(id);
      audits = [];

      const dto = await LawyerProfileSvc.update(id, { registration: { country: "UK", registrationNumber: String(crypto.randomInt(100000, 999999)) } });
      expect(dto.verification.status).to.equal("PENDING");
      expect((await userOf(id)).planTrialEndsAt).to.deep.equal(planTrialEndsAt);
      expect(await PlanGateSvc.stateOf(id)).to.equal("OPEN");
      expect(audits.map((a) => a.action)).not.to.include("lawyer.application.auto_verified");
    });

    it("keeps an incomplete application unsubmitted, with no trial", async () => {
      const email = address();
      await invite(email, "UK");
      const id = await signUp(email, "UK");
      const dto = await LawyerProfileSvc.update(id, { registration: { country: "UK", regulator: "SRA" } });
      expect(dto.verification.status).to.equal("UNSUBMITTED");
      expect((await userOf(id)).planTrialEndsAt).to.equal(null);
      expect(await PlanGateSvc.stateOf(id)).to.equal("AWAITING_VERIFICATION");
    });

    it("goes to the admin queue for a lawyer nobody invited", async () => {
      const email = address("uninvited");
      const id = await signUp(email, "UK");
      const dto = await submit(id, "UK");
      expect(dto.verification.status).to.equal("PENDING");
      expect((await userOf(id)).planTrialEndsAt).to.equal(null);
    });
  });

  describe("AI during the invite's trial", () => {
    /** AI spend well past any plan's allowance (and these accounts have no plan at all: $0). */
    const spend = (userId: string, usd = 500) =>
      prisma.llmUsage.create({ data: { userId, provider: "OPENAI", feature: "chat", source: "ESTIMATED", inputTokens: 1, outputTokens: 1, totalTokens: 2, estimatedCostUsd: usd } });

    async function invitedOnTrial() {
      const email = address();
      await invite(email, "UK");
      const id = await signUp(email, "UK");
      await submit(id, "UK");
      return id;
    }

    it("has no ceiling until the trial ends, whatever was spent", async () => {
      const id = await invitedOnTrial();
      await spend(id);
      const { planTrialEndsAt } = await userOf(id);

      const info = await AccountLimitsSvc.allowanceInfo(id);
      expect(info).to.include({ limited: false, locked: false, trialEnded: false });
      expect(info.unlimitedUntil).to.deep.equal(planTrialEndsAt);
      await AccountLimitsSvc.assertAccountHasBudget(id);

      const res = await request(app).get("/api/users/me/ai-allowance").set({ Authorization: `Bearer ${loginToken(id, false).accessToken}` });
      expect(res.status).to.equal(200);
      expect(res.body).to.include({ limited: false, locked: false, unlimitedUntil: planTrialEndsAt!.toISOString() });

      // The sign-up free credit (FREE_CREDIT_USD) doesn't cap it either, until the trial ends.
      await prisma.user.update({ where: { id }, data: { freeCreditUsd: 5 } });
      expect(await AuthRepo.findFreeCredit(id)).to.equal(null);
      await prisma.user.update({ where: { id }, data: { planTrialEndsAt: new Date(Date.now() - 1000) } });
      expect(await AuthRepo.findFreeCredit(id)).to.equal(5);
    });

    it("locks like any trial once it has ended", async () => {
      const id = await invitedOnTrial();
      await prisma.user.update({ where: { id }, data: { planTrialEndsAt: new Date(Date.now() - 1000) } });

      const info = await AccountLimitsSvc.allowanceInfo(id);
      expect(info).to.include({ locked: true, trialEnded: true, unlimitedUntil: null });
      expect(await errorOf(AccountLimitsSvc.assertAccountHasBudget(id))).to.deep.equal({ status: 403, code: "PLAN_TRIAL_ENDED" });
    });

    it("keeps the plan's ceiling for a lawyer on a trial nobody invited them to", async () => {
      const id = await signUp(address("uninvited"), "UK");
      await prisma.user.update({ where: { id }, data: { verifyBeforePlan: false, planTrialEndsAt: new Date(Date.now() + 10 * DAY_MS) } });
      await spend(id);

      const info = await AccountLimitsSvc.allowanceInfo(id);
      expect(info).to.include({ limited: true, locked: true, unlimitedUntil: null });
      expect(await errorOf(AccountLimitsSvc.assertAccountHasBudget(id))).to.deep.equal({ status: 403, code: "ACCOUNT_ALLOWANCE_REACHED" });
    });
  });

  describe("the reminder before the link expires (#835)", () => {
    const HOUR = 60 * 60 * 1000;
    const REMINDER_SUBJECT = "Your ilovelawyer invitation expires soon";
    let year = 0;
    /** A moment no real invite in the dev DB is near, a different one per test, so a sweep only
     * ever finds this test's invites. */
    const fresh = () => new Date(Date.UTC(2031 + ++year, 0, 5, 9, 30));
    const at = (t0: Date, ms: number) => new Date(t0.getTime() + ms);
    const reminders = (to: string) => emails.filter((m) => m.to === to && m.subject === REMINDER_SUBJECT);
    const tokenIn = (mail: { text?: string }) => mail.text!.match(/lawyerInvite=([A-Za-z0-9_-]+)/)![1];
    const row = (id: string) => prisma.lawyerInvite.findUniqueOrThrow({ where: { id }, select: { expiresAt: true, reminderSentAt: true, lastSentAt: true } });

    it("emails the lawyer once, a day before, with a new link that works until the same expiry", async () => {
      const t0 = fresh();
      const email = address("remind");
      const invite = await LawyerInviteSvc.create({ email, site: "PH" }, adminId, t0);
      const first = tokenSentTo(email);
      const expiresAt = new Date(invite.expiresAt);
      // The invite email gives the expiry to the minute, in the site's zone.
      expect(emails.find((m) => m.to === email)!.text).to.include(`expires on ${formatDateTime(expiresAt, "PH")}.`);
      expect(formatDateTime(expiresAt, "PH")).to.match(/ at \d{1,2}:\d{2} (am|pm) \(PHT\)$/);

      const early = at(t0, 12 * DAY_MS);
      expect(await LawyerInviteSvc.remindDue(early)).to.equal(0);
      expect(toAdminLawyerInvite((await LawyerInviteRepo.findById(invite.id))!, early)).to.include({ expiringSoon: false, reminderSentAt: null });

      const due = at(t0, 13 * DAY_MS + HOUR);
      expect(await LawyerInviteSvc.remindDue(due)).to.equal(1);
      const [mail] = reminders(email);
      expect(mail.text).to.include(`your invitation expires on ${formatDateTime(expiresAt, "PH")}.`);
      expect(mail.text).to.include("/signup?lawyerInvite=");
      const second = tokenIn(mail);
      expect(second).to.not.equal(first);
      expect(await LawyerInviteSvc.lookup(second, due)).to.include({ status: "valid", email, site: "PH" });
      expect(await errorOf(LawyerInviteSvc.lookup(first, due))).to.deep.equal({ status: 404, code: "INVITE_NOT_FOUND" });
      expect(await row(invite.id)).to.deep.include({ expiresAt, reminderSentAt: due });
      expect(audits.filter((a) => a.action === "system.lawyer_invite.reminded")).to.deep.equal([
        { action: "system.lawyer_invite.reminded", actorId: null, targetType: "lawyer_invite", targetId: invite.id, payload: { email, site: "PH", expiresAt: expiresAt.toISOString() } },
      ]);
      expect(toAdminLawyerInvite((await LawyerInviteRepo.findById(invite.id))!, due)).to.deep.include({ expiringSoon: true, reminderSentAt: due });

      // Never a second time for the same send, even from two overlapping runs.
      const later = at(t0, 13 * DAY_MS + 2 * HOUR);
      expect((await Promise.all([LawyerInviteSvc.remindDue(later), LawyerInviteSvc.remindDue(later)])).reduce((a, b) => a + b)).to.equal(0);
      expect(reminders(email)).to.have.length(1);
      // Past the expiry it's EXPIRED, and the list no longer calls it expiring soon.
      expect(toAdminLawyerInvite((await LawyerInviteRepo.findById(invite.id))!, at(expiresAt, HOUR))).to.include({ status: "EXPIRED", expiringSoon: false });
    });

    it("sends one email when two runs overlap", async () => {
      const t0 = fresh();
      const email = address("remind-race");
      await LawyerInviteSvc.create({ email, site: "KR" }, adminId, t0);
      const due = at(t0, 13 * DAY_MS + HOUR);
      const counts = await Promise.all([LawyerInviteSvc.remindDue(due), LawyerInviteSvc.remindDue(due), LawyerInviteSvc.remindDue(due)]);
      expect(counts.reduce((a, b) => a + b)).to.equal(1);
      expect(reminders(email)).to.have.length(1);
      expect(reminders(email)[0].text).to.match(/오(전|후) \d{1,2}:\d{2} \(KST\)\./);
    });

    it("leaves accepted, revoked and expired invites alone, and addresses that now have an account", async () => {
      const t0 = fresh();
      const accepted = await LawyerInviteSvc.create({ email: address("remind-accepted"), site: "UK" }, adminId, t0);
      await prisma.lawyerInvite.update({ where: { id: accepted.id }, data: { status: "ACCEPTED", acceptedAt: t0 } });
      const revoked = await LawyerInviteSvc.create({ email: address("remind-revoked"), site: "UK" }, adminId, t0);
      await LawyerInviteSvc.revoke(revoked.id, adminId, t0);
      const expired = await LawyerInviteSvc.create({ email: address("remind-expired"), site: "UK" }, adminId, at(t0, -2 * DAY_MS));
      const signedUp = await LawyerInviteSvc.create({ email: address("remind-account"), site: "UK" }, adminId, t0);
      userIds.push((await prisma.user.create({ data: { email: signedUp.email, username: `lawyer-invite-spec-${tag}-remind-account`, role: "LAWYER" } })).id);

      expect(await LawyerInviteSvc.remindDue(at(t0, 13 * DAY_MS + HOUR))).to.equal(0);
      expect(emails.filter((m) => m.subject === REMINDER_SUBJECT)).to.deep.equal([]);
      for (const invite of [accepted, revoked, expired, signedUp]) expect((await row(invite.id)).reminderSentAt).to.equal(null);
    });

    it("starts over after a resend: the new expiry gets its own reminder", async () => {
      const t0 = fresh();
      const email = address("remind-resend");
      const invite = await LawyerInviteSvc.create({ email, site: "UK" }, adminId, t0);
      expect(await LawyerInviteSvc.remindDue(at(t0, 13 * DAY_MS + HOUR))).to.equal(1);

      const resentAt = at(t0, 13 * DAY_MS + 2 * HOUR);
      await LawyerInviteSvc.resend(invite.id, {}, adminId, resentAt);
      expect(await row(invite.id)).to.deep.include({ reminderSentAt: null, expiresAt: at(resentAt, 14 * DAY_MS) });
      expect(await LawyerInviteSvc.remindDue(at(resentAt, HOUR))).to.equal(0);

      expect(await LawyerInviteSvc.remindDue(at(resentAt, 13 * DAY_MS + HOUR))).to.equal(1);
      expect(reminders(email)).to.have.length(2);
      // The link in the second reminder is the one that works.
      expect(await LawyerInviteSvc.lookup(tokenIn(reminders(email)[1]), at(resentAt, 13 * DAY_MS + HOUR))).to.include({ status: "valid" });
    });
  });
});
