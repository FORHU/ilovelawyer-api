/**
 * Local test only: an invited UK lawyer whose 30-day invite trial has already run out, to check by
 * hand what the lawyer app does once a trial is over (docs/adr/0023, AccountLimitsSvc). It goes
 * through the real flow (admin invite → sign-up and email verification → application approved on
 * submission → trial started), then moves every date back so the trial ended an hour ago.
 *
 *   NODE_ENV=development npx ts-node --files scripts/seed-expired-invited-lawyer.ts [email]
 *
 * Refuses an email that already has an account. Emails during setup are only logged; the running
 * API's hourly trial sweep then sends the real "your trial has ended" email and notification.
 */
import bcrypt from "bcrypt";
import crypto from "crypto";
import prisma from "../src/lib/prisma";
import * as mailer from "../src/utils/mailer";
import { BCRYPT_SALT_ROUNDS } from "../src/constants/auth.constants";
import { termsVersionFor, publishedNoticeVersion } from "../src/constants";
import { DAY_MS } from "../src/constants/plan-trial.constants";
import AuthRepo from "../src/repositories/auth.repository";
import TenantRepo from "../src/repositories/tenant.repository";
import AuthSvc from "../src/services/auth.service";
import LawyerInviteSvc from "../src/services/lawyer-invite.service";
import LawyerProfileSvc from "../src/services/lawyer-profile.service";
import PaymentPlanSvc from "../src/services/payment-plan.service";

const EMAIL = (process.argv[2] ?? "shaved.acceptance.5jd4f9@yopmail.com").trim().toLowerCase();
const PASSWORD = "Trial-Expired-2026!";
const NAME = "Expired Trial Lawyer";
const SITE = "UK" as const;
const TRIAL_DAYS = 30;
const HOUR_MS = 60 * 60 * 1000;

async function main() {
  if (await AuthRepo.findByEmail(EMAIL)) throw new Error(`${EMAIL} already has an account: delete it first, or pass another email.`);
  const admin = await prisma.user.findFirst({ where: { role: "ADMIN" }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, email: true } });
  if (!admin) throw new Error("No ADMIN account in this database to send the invite from.");
  const tenantId = await TenantRepo.findIdByCode(SITE);
  if (!tenantId) throw new Error(`No ${SITE} tenant in this database.`);
  const area = await prisma.practiceArea.findFirst({ where: { country: SITE, isActive: true }, orderBy: { sortOrder: "asc" }, select: { id: true, name: true } });
  if (!area) throw new Error(`No active ${SITE} practice area.`);

  // Setup emails would carry links that no longer mean anything once the dates move: log them instead.
  (mailer as any).sendEmail = async (mail: { to: string; subject: string }) => {
    console.log(`  (email not sent) to ${mail.to}: ${mail.subject}`);
    return "skipped";
  };

  // 1. The admin invites them, for 30 days.
  const invite = await LawyerInviteSvc.create({ email: EMAIL, site: SITE, trialDays: TRIAL_DAYS, note: "Seeded: expired-trial test account" }, admin.id);
  console.log(`Invite ${invite.id} from ${admin.name || admin.email}`);

  // 2. They sign up with a password, as the sign-up form does, and enter the emailed code: the claim.
  const user = await AuthRepo.createUser({
    username: `expired-trial-${crypto.randomUUID().slice(0, 8)}`,
    email: EMAIL,
    password: await bcrypt.hash(PASSWORD, BCRYPT_SALT_ROUNDS),
    name: NAME,
    role: "LAWYER",
    tenantId,
    paymentPlanId: await PaymentPlanSvc.defaultIdForTenant(tenantId),
    termsVersion: termsVersionFor("LAWYER", SITE),
    privacyNoticeVersion: publishedNoticeVersion("LAWYER", SITE),
    verifyBeforePlan: AuthSvc.verifiesBeforePlan("LAWYER", SITE),
  });
  const otp = String(crypto.randomInt(100000, 999999));
  await prisma.user.update({ where: { id: user.id }, data: { emailVerificationCode: otp, emailVerificationExpiry: new Date(Date.now() + 10 * 60 * 1000) } });
  await AuthSvc.verifyOtp(EMAIL, otp);

  // 3. Their application: approved on submission, which starts the invite's trial. Then setup is done.
  const saved = await LawyerProfileSvc.update(user.id, {
    registration: { country: "UK", regulator: "SRA", registrationNumber: String(crypto.randomInt(100000, 999999)), qualifiedJurisdictions: ["England and Wales"] },
    practiceAreaIds: [area.id],
  });
  if (saved.verification.status !== "VERIFIED") throw new Error(`Application is ${saved.verification.status}, expected VERIFIED: the invite wasn't claimed.`);
  await AuthRepo.setSetupCompleted(user.id);

  // A case from the trial, to check that existing work still opens read-only.
  await prisma.case.create({ data: { userId: user.id, organizationId: null, caseName: "Case from the trial", status: "ACTIVE" } });

  // 4. Back-date it all: the trial started 30 days and an hour ago, so it ended an hour ago. The
  // reminder counts as sent (3 days before the end); the "ended" notice is left for the sweep.
  const trialStart = new Date(Date.now() - TRIAL_DAYS * DAY_MS - HOUR_MS);
  const trialEnd = new Date(trialStart.getTime() + TRIAL_DAYS * DAY_MS);
  const invitedAt = new Date(trialStart.getTime() - 2 * HOUR_MS);
  const signedUpAt = new Date(trialStart.getTime() - HOUR_MS);
  await prisma.user.update({
    where: { id: user.id },
    data: {
      createdAt: signedUpAt,
      soloChosenAt: signedUpAt,
      planChosenAt: trialStart,
      planTrialEndsAt: trialEnd,
      planTrialReminderSentAt: new Date(trialEnd.getTime() - 3 * DAY_MS),
      planTrialEndedNotifiedAt: null,
      setupCompletedAt: trialStart,
    },
  });
  await prisma.lawyerInvite.update({
    where: { id: invite.id },
    data: { createdAt: invitedAt, lastSentAt: invitedAt, expiresAt: new Date(invitedAt.getTime() + 14 * DAY_MS), acceptedAt: signedUpAt },
  });
  await prisma.lawyerClientProfile.update({
    where: { userId: user.id },
    data: { submittedAt: trialStart, verifiedAt: trialStart, firstVerifiedAt: trialStart },
  });

  console.log("\nDone: an invited UK lawyer whose 30-day trial ended an hour ago.");
  console.log(`  Email:     ${EMAIL}`);
  console.log(`  Password:  ${PASSWORD}`);
  console.log(`  User id:   ${user.id}`);
  console.log(`  Trial:     ${trialStart.toISOString()} → ${trialEnd.toISOString()}`);
}

// The services leave connections open (queues, caches), so exit once done rather than wait on them.
main()
  .then(() => prisma.$disconnect().then(() => process.exit(0)))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
