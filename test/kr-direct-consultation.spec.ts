import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../src/app";
import { randomUUID } from "node:crypto";
import { expect } from "chai";
import { before, after, describe, it } from "mocha";
import * as mailer from "../src/utils/mailer";
import { ACCESS_TOKEN_SECRET, USER_APP_URL } from "../src/config";
import KrApprovalEmail from "../src/markets/kr/approval-alert";
import Bell from "../src/services/notification.service";
import { listNotificationsSchema } from "../src/validation/notification.validation";
import prisma from "../src/lib/prisma";
import { KR_CONSULTATION_VERSION, KR_SHARING_VERSION, krSharingPurposes } from "../src/markets/kr/consultation";
import Requests from "../src/services/client-request.service";
import Lawyers, {
  LawyerContext,
} from "../src/services/client-request-lawyer.service";
import Briefs from "../src/services/client-request-brief.service";
import Notifications from "../src/services/client-request-notify.service";
import ClaimRepo from "../src/repositories/client-request-claim.repository";
import RequestRepo from "../src/repositories/client-request.repository";
import Documents from "../src/services/document.service";
import { firmScope, ownScope } from "../src/utils/workspace";
import HttpError from "../src/utils/http-error";

async function refused(
  action: Promise<unknown>,
  status: number,
  code?: string,
) {
  let error: unknown;
  try {
    await action;
  } catch (caught) {
    error = caught;
  }
  expect(error).to.be.instanceOf(HttpError);
  expect((error as HttpError).statusCode).to.equal(status);
  if (code) expect((error as HttpError).code).to.equal(code);
}

describe("Korean selected-lawyer consultation", () => {
  const suffix = randomUUID();
  const participantIds: string[] = [];
  let client: string;
  let lawyer: LawyerContext;
  let other: LawyerContext;
  let org: string;
  let area: string;
  let id: string;
  let sourceCase: string;
  let fileId: string;
  const workspace = () => ({
    id: org,
    role: "OWNER" as const,
    tenantCode: "KR" as const,
  });
  const note = `Private free text ${suffix}`;
  async function createCase() {
    const row = await prisma.case.create({
      data: {
        userId: client,
        organizationId: org,
        caseName: `Private title ${suffix}`,
        caseAreas: ["EMPLOYMENT"],
        clientCaseAreas: ["EMPLOYMENT"],
        notes: note,
        parties: {
          create: {
            name: `Private party ${suffix}`,
            designation: "Respondent",
          },
        },
      },
    });
    return row.id;
  }
  const submit = (caseId: string) =>
    Requests.create(workspace(), client, {
      caseId,
      note,
      lawyerId: lawyer.userId,
      consentVersion: KR_CONSULTATION_VERSION,
      consentAccepted: true,
      sharing: { version: KR_SHARING_VERSION, purposes: krSharingPurposes.map((p) => p.purpose), names: [`Consented party ${suffix}`] },
    });
  const announce = Notifications.announceInBackground;
  const generate = Briefs.generateInBackground;
  const sendEmail = mailer.sendEmail;
  const originalOrigins = [...USER_APP_URL];
  const approvalEmails: Parameters<typeof sendEmail>[0][] = [];
  let smtpAvailable = false;
  const fromClient = () => Bell.list(client, null, { type: "KR_CONSULTATION_APPROVED", unreadOnly: true, limit: 20 });
  let generationCalls = 0;
  before(async () => {
    USER_APP_URL.splice(0, USER_APP_URL.length, "https://uk-client.ilovelawyer.com", "https://kr-client.ilovelawyer.com");
    Object.assign(mailer, { sendEmail: async (mail: Parameters<typeof sendEmail>[0]) => {
      if (!smtpAvailable) throw new Error("Isolated SMTP failure");
      approvalEmails.push(mail);
      return "sent";
    } });
    const tenant = await prisma.tenant.upsert({
      where: { code: "KR" },
      create: { code: "KR", name: "대한민국" },
      update: {},
    });
    const practice = await prisma.practiceArea.create({
      data: { name: `KR ${suffix}`, country: "KR", caseArea: "EMPLOYMENT" },
    });
    area = practice.id;
    await prisma.caseArea.upsert({
      where: { country_code: { country: "KR", code: "EMPLOYMENT" } },
      create: {
        country: "KR",
        code: "EMPLOYMENT",
        name: "노동",
        description: "노동",
      },
      update: {},
    });
    for (const role of ["USER", "LAWYER", "LAWYER"] as const) {
      const key = randomUUID();
      const user = await prisma.user.create({
        data: {
          email: `kr-${key}@example.test`,
          username: key,
          name: `Private name ${key}`,
          tenantId: tenant.id,
          role,
          approvalStatus: "ACTIVE",
          isEmailVerified: true,
          verifyBeforePlan: role === "LAWYER",
          soloChosenAt: role === "LAWYER" ? new Date() : null,
          onboardingCompleted: true,
        },
      });
      participantIds.push(user.id);
      if (role === "LAWYER")
        await prisma.lawyerClientProfile.create({
          data: {
            userId: user.id,
            country: "KR",
            acceptingRequests: true,
            verificationStatus: "VERIFIED",
            firstVerifiedAt: new Date(),
            practiceAreas: { create: { practiceAreaId: area } },
          },
        });
    }
    client = participantIds[0];
    lawyer = {
      userId: participantIds[1],
      organizationId: null,
      tenantCode: "KR",
    };
    other = { ...lawyer, userId: participantIds[2] };
    const organization = await prisma.organization.create({
      data: {
        name: suffix,
        slug: suffix,
        tenantId: tenant.id,
        createdById: client,
        isPersonal: true,
        packageSku: "SOLO",
        members: {
          create: { userId: client, role: "OWNER", status: "ACCEPTED" },
        },
      },
    });
    org = organization.id;
    Notifications.announceInBackground = () => {};
    Briefs.generateInBackground = () => {
      generationCalls++;
    };
    sourceCase = await createCase();
  });
  after(async () => {
    Object.assign(mailer, { sendEmail });
    USER_APP_URL.splice(0, USER_APP_URL.length, ...originalOrigins);
    Notifications.announceInBackground = announce;
    Briefs.generateInBackground = generate;
    await prisma.auditEvent.deleteMany({
      where: { actorId: { in: participantIds } },
    });
    await prisma.case.deleteMany({ where: { userId: { in: participantIds } } });
    if (fileId) await prisma.file.deleteMany({ where: { id: fileId } });
    if (org) await prisma.organization.deleteMany({ where: { id: org } });
    await prisma.user.deleteMany({ where: { id: { in: participantIds } } });
    if (area) await prisma.practiceArea.deleteMany({ where: { id: area } });
  });
  it("requires a selected lawyer, fresh consent and an explicit decision", async () => {
    const consent = {
      caseId: sourceCase,
      consentVersion: KR_CONSULTATION_VERSION,
      consentAccepted: true,
    };
    await refused(
      Requests.create(workspace(), client, consent),
      400,
      "LAWYER_REQUIRED",
    );
    await refused(
      Requests.create(workspace(), client, {
        ...consent,
        lawyerId: lawyer.userId,
        consentAccepted: false,
      }),
      400,
      "CONSENT_REQUIRED",
    );
    await refused(
      Requests.create(workspace(), client, {
        ...consent,
        lawyerId: lawyer.userId,
        consentVersion: "old",
      }),
      409,
      "CONSENT_VERSION_STALE",
    );
  });
  it("saves a provider-free catalogue brief and keeps identities/notes inaccessible at the first stage", async () => {
    const result = await submit(sourceCase);
    id = result.id;
    expect(result).to.include({
      workflow: "KR_DIRECT",
      status: "ROUTED",
      consentVersion: KR_CONSULTATION_VERSION,
    });
    expect(await prisma.krRequestConsent.count({ where: { requestId: id, lawyerId: lawyer.userId, version: KR_SHARING_VERSION } })).to.equal(3);
    expect(result.requestedLawyer?.id).to.equal(lawyer.userId);
    expect(result.consentAcceptedAt).to.be.instanceOf(Date);
    expect(krSharingPurposes.map((p) => p.text).join(" ")).not.to.match(/draft|익명|조건에 맞는/i);
    const before = await Lawyers.get(lawyer, id);
    expect(JSON.stringify(before)).not.to.include("Private");
    const brief = await Briefs.generate(id);
    expect(brief).to.deep.equal(await Briefs.current(id));
    expect(brief?.caseAreas).to.have.length(1);
    expect(generationCalls).to.equal(0);
    await refused(Lawyers.get(other, id), 404);
    await refused(Lawyers.parties(lawyer, id), 404);
    await refused(Lawyers.intakePackage(lawyer, id), 404);
    expect(await RequestRepo.openToAll(id, new Date())).to.equal(false);
    await refused(submit(sourceCase), 409, "REQUEST_ALREADY_OPEN");
  });
  it("lets a verified KR lawyer open an eligible request before choosing a plan, without opening paid tools", async () => {
    const auth = `Bearer ${jwt.sign({ userId: lawyer.userId }, ACCESS_TOKEN_SECRET)}`;
    const inbox = await request(app).get("/api/client-requests").set("Authorization", auth).expect(200);
    expect(inbox.body.data.map((r: { id: string }) => r.id)).to.include(id);
    await request(app).get(`/api/v1/client-requests/${id}`).set("Authorization", auth).expect(200);
    const budget = await request(app).get(`/api/client-requests/${id}/ai-budget`).set("Authorization", auth).expect(403);
    expect(budget.body.code).to.equal("PLAN_NOT_CHOSEN");
    await request(app).get("/api/client-requests").expect(401);
  });

  it("retains current verification and each other tenant's request rules", async () => {
    const auth = `Bearer ${jwt.sign({ userId: other.userId }, ACCESS_TOKEN_SECRET)}`;
    const inbox = () => request(app).get("/api/client-requests").set("Authorization", auth);
    const where = { userId: other.userId };
    const kr = await prisma.tenant.findUniqueOrThrow({ where: { code: "KR" } });
    try {
      await prisma.lawyerClientProfile.update({ where, data: { verificationStatus: "PENDING", firstVerifiedAt: null } });
      expect((await inbox().expect(403)).body.code).to.equal("VERIFICATION_REQUIRED");
      await prisma.lawyerClientProfile.update({ where, data: { firstVerifiedAt: new Date() } });
      await inbox().expect(403);
      for (const code of ["UK", "PH"] as const) {
        const tenant = await prisma.tenant.upsert({ where: { code }, create: { code, name: code }, update: {} });
        await prisma.user.update({ where: { id: other.userId }, data: { tenantId: tenant.id, verifyBeforePlan: code === "UK" } });
        await prisma.lawyerClientProfile.update({ where, data: { country: code, verificationStatus: "VERIFIED" } });
        const response = await inbox().expect(403);
        expect(response.body.code).to.equal(code === "UK" ? "PLAN_NOT_CHOSEN" : "NOT_UK_TENANT");
      }
    } finally {
      await prisma.user.update({ where: { id: other.userId }, data: { tenantId: kr.id, verifyBeforePlan: true } });
      await prisma.lawyerClientProfile.update({ where, data: { country: "KR", verificationStatus: "VERIFIED", firstVerifiedAt: new Date() } });
    }
  });

  it("opens only conflict names after claim and rejects old quotation-writing routes", async () => {
    const auth = `Bearer ${jwt.sign({ userId: lawyer.userId }, ACCESS_TOKEN_SECRET)}`;
    await request(app).post(`/api/v1/client-requests/${id}/claim`).set("Authorization", auth).expect(200);
    expect((await Requests.get(client, id)).status).to.equal("CLAIMED");
    const parties = await Lawyers.parties(lawyer, id);
    expect(parties.parties.map((p) => p.name)).to.deep.equal([`Consented party ${suffix}`]);
    expect(
      parties.parties.every((person) => Object.keys(person).length === 1),
    ).to.equal(true);
    await refused(Lawyers.parties(other, id), 404);
    await refused(Lawyers.intakePackage(lawyer, id), 409);
    await refused(
      Lawyers.approve(lawyer, id, false),
      400,
      "CONFLICT_CHECK_REQUIRED",
    );
    const quote = {
      type: "FIRST_CONSULTATION" as const,
      amount: { currency: "KRW", amountMinor: 0 },
      message: "test",
      expiresAt: new Date(Date.now() + 86400000),
    };
    await refused(
      Lawyers.saveQuotation(lawyer, id, quote),
      410,
      "QUOTATIONS_REMOVED",
    );
    await refused(Lawyers.sendQuotation(lawyer, id), 410, "QUOTATIONS_REMOVED");
    await refused(Lawyers.quote(lawyer, id, quote), 410, "QUOTATIONS_REMOVED");
    expect(await prisma.quotation.count({ where: { requestId: id } })).to.equal(
      0,
    );
  });
  it("persists an owned matter and one conflict confirmation across reads and approval retries", async () => {
    await refused(Lawyers.approve(other, id, true), 404);
    await refused(Lawyers.approve(lawyer, id, true), 403, "CONSENT_REQUIRED");
    expect(await prisma.case.count({ where: { copiedFromCaseId: sourceCase } })).to.equal(0);
    const approval = { lawyerId: lawyer.userId, version: KR_SHARING_VERSION, purposes: ["APPROVAL_CASE", "APPROVAL_SENSITIVE"] };
    await refused(Requests.approvalConsents(other.userId, id, approval), 409, "INVALID_REQUEST_STATUS");
    await Requests.approvalConsents(client, id, approval);
    await Requests.approvalConsents(client, id, approval);
    expect(await prisma.krRequestConsent.count({ where: { requestId: id } })).to.equal(5);
    const file = await prisma.file.create({
      data: { filename: "private.pdf", s3Key: `kr-test/${suffix}.pdf` },
    });
    fileId = file.id;
    const original = await prisma.document.create({
      data: {
        name: "Private document",
        caseId: sourceCase,
        userId: client,
        organizationId: org,
        fileId,
      },
    });
    const unavailable = await prisma.document.create({
      data: {
        name: "Missing file",
        caseId: sourceCase,
        userId: client,
        organizationId: org,
      },
    });
    await refused(
      Lawyers.approve(lawyer, id, true),
      409,
      "CASE_DOCUMENT_UNAVAILABLE",
    );
    expect(
      await prisma.case.count({ where: { copiedFromCaseId: sourceCase } }),
    ).to.equal(0);
    expect((await Requests.get(client, id)).status).to.equal("CLAIMED");
    expect((await fromClient()).notifications).to.have.length(0);
    await Documents.delete(unavailable.id, firmScope(org), client);
    const results = await Promise.allSettled([
      Lawyers.approve(lawyer, id, true),
      Lawyers.approve(lawyer, id, true),
    ]);
    const successful = results.filter((entry) => entry.status === "fulfilled");
    expect(successful.length).to.equal(2);
    const engaged = await Lawyers.get(lawyer, id);
    const owned = engaged.engagement?.lawyerCaseId;
    expect(owned).to.be.a("string").and.not.equal(sourceCase);
    expect(
      (await Lawyers.approve(lawyer, id, true)).engagement?.lawyerCaseId,
    ).to.equal(owned);
    expect((await Requests.get(client, id)).status).to.equal("ENGAGED");
    expect(
      await prisma.case.findUniqueOrThrow({ where: { id: owned! } }),
    ).to.include({
      userId: lawyer.userId,
      copiedFromCaseId: sourceCase,
      notes: note,
    });
    expect(
      await prisma.auditEvent.count({
        where: { caseId: sourceCase, action: "client_request.approved" },
      }),
    ).to.equal(1);
    for (const result of results) {
      if (result.status === "fulfilled")
        expect(result.value.engagement?.lawyerCaseId).to.equal(owned);
      else expect(result.reason).to.have.property("statusCode", 409);
    }
    const copied = await prisma.document.findFirstOrThrow({
      where: { caseId: owned!, copiedFromId: original.id },
    });
    expect(copied.id).not.to.equal(original.id);
    expect(copied).to.include({
      userId: lawyer.userId,
      organizationId: null,
      fileId,
    });
    await refused(
      Documents.getById(copied.id, ownScope(other.userId), other.userId),
      404,
    );
    await refused(Documents.getById(copied.id, firmScope(org), client), 404);
    await Documents.delete(original.id, firmScope(org), client);
    expect(
      await prisma.file.findUniqueOrThrow({ where: { id: fileId } }),
    ).to.have.property("fileStatus", "ACTIVE");
    const readable = await Documents.getById(
      copied.id,
      ownScope(lawyer.userId),
      lawyer.userId,
    );
    expect(readable.fileUrl).to.be.a("string");
    expect(
      await prisma.document.findUnique({ where: { id: original.id } }),
    ).to.equal(null);
    expect(
      await prisma.case.count({ where: { copiedFromCaseId: sourceCase } }),
    ).to.equal(1);
  });
  it("saves one named, private client bell and retries a failed email once across concurrent workers", async () => {
    const { notifications } = await fromClient();
    expect(notifications).to.have.length(1);
    const [bell] = notifications;
    const [recipient, approver] = await Promise.all([client, lawyer.userId].map((id) => prisma.user.findUniqueOrThrow({ where: { id } })));
    expect(bell).to.include({ userId: client, type: "KR_CONSULTATION_APPROVED", link: `/cases/${sourceCase}?tab=lawyer`, isRead: false });
    expect(bell.title).to.contain(approver.name!).and.to.contain("승인");
    for (const word of ["사건 자료", "첨부 서류", "기존 상담 대화", "사본"]) expect(bell.message).to.contain(word);
    expect(bell.message).not.to.contain(note);
    expect((await Bell.list(other.userId, null, { type: bell.type })).notifications).to.have.length(0);
    expect(listNotificationsSchema.validate({ type: bell.type, unreadOnly: "true" }).error).to.equal(undefined);
    await Bell.markRead(bell.id, other.userId);
    expect((await fromClient()).notifications).to.have.length(1);
    await Bell.markRead(bell.id, client);
    expect((await fromClient()).notifications).to.have.length(0);
    expect((await Bell.list(client, null, { type: "SYSTEM" })).notifications.every((item) => item.type === "SYSTEM")).to.equal(true);
    // The service starts immediate delivery after commit. Wait for its failed attempt to be requeued.
    const queued = () => prisma.krApprovalEmail.findUniqueOrThrow({ where: { notificationId: bell.id } });
    let job = await queued();
    const timeout = Date.now() + 5000;
    while ((!job.attempts || job.nextAttemptAt.getTime() > Date.now() + 2 * 60_000) && Date.now() < timeout) {
      await new Promise((r) => setTimeout(r, 5));
      job = await queued();
    }
    expect(job).to.include({ attempts: 1, sentAt: null });
    expect(job.nextAttemptAt.getTime()).to.be.lessThan(Date.now() + 2 * 60_000);
    expect(await KrApprovalEmail.deliver(bell.id)).to.equal(false);
    smtpAvailable = true;
    const due = new Date(job.nextAttemptAt.getTime() + 1);
    await Promise.all([KrApprovalEmail.retryDue(due), KrApprovalEmail.deliver(bell.id, due)]);
    await Lawyers.approve(lawyer, id, true);
    await KrApprovalEmail.retryDue(due);
    expect((await queued()).sentAt).to.be.instanceOf(Date);
    expect((await queued()).attempts).to.equal(2);
    expect(approvalEmails).to.have.length(1);
    expect(approvalEmails[0]).to.include({ to: recipient.email, subject: bell.title, messageId: `<kr-approval-${bell.id}@ilovelawyer.com>` });
    expect(approvalEmails[0].text).to.contain(bell.message).and.to.contain(`https://kr-client.ilovelawyer.com${bell.link}`);
    expect(approvalEmails[0].text).not.to.contain(note);
  });
  it("ends a held named review once, preserving its selected recipient and closing access to the inbox", async () => {
    const request = await submit(await createCase());
    await Lawyers.claim(lawyer, request.id);
    const now = new Date();
    await prisma.clientRequestClaim.updateMany({ where: { requestId: request.id }, data: { expiresAt: new Date(now.getTime() - 1000) } });
    const claim = (await ClaimRepo.findLapsed(now)).find((row) => row.requestId === request.id)!;
    expect(claim.request.consentVersion).to.equal(KR_CONSULTATION_VERSION);
    expect(await ClaimRepo.lapse(claim, now)).to.equal(true);
    expect(await ClaimRepo.lapse(claim, now)).to.equal(false);
    expect((await Requests.get(client, request.id)).status).to.equal("EXPIRED");
    expect((await Lawyers.get(lawyer, request.id)).status).to.equal("EXPIRED");
    expect(await RequestRepo.openToAll(request.id, now)).to.equal(false);
    expect(await prisma.clientRequest.findUniqueOrThrow({ where: { id: request.id } })).to.include({ requestedOnly: true, requestedLawyerId: lawyer.userId });
    await refused(Lawyers.get(other, request.id), 404);
  });
  it("never widens the KR recipient at expiry and keeps the legacy direct routing rule", async () => {
    const another = await createCase();
    const expiry = await submit(another);
    const later = new Date(Date.now() + 3 * 86400000);
    expect(await RequestRepo.openToAll(expiry.id, later)).to.equal(false);
    expect(await RequestRepo.expire(expiry.id, later)).to.deep.equal([]);
    expect((await Requests.get(client, expiry.id)).status).to.equal("EXPIRED");
    const old = await prisma.clientRequest.create({
      data: {
        caseId: another,
        clientId: client,
        status: "ROUTED",
        requestedLawyerId: lawyer.userId,
        requestedOnly: true,
        consentVersion: "legacy",
        consentAcceptedAt: new Date(),
        routingExpiresAt: later,
      },
    });
    expect(await RequestRepo.openToAll(old.id, later)).to.equal(true);
    expect((await Requests.get(client, old.id)).workflow).to.equal("LEGACY");
  });
});
