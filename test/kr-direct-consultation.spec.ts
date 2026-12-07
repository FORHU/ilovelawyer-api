import request from "supertest";
import jwt from "jsonwebtoken";
import app from "../src/app";
import { randomUUID } from "node:crypto";
import { expect } from "chai";
import { before, after, describe, it } from "mocha";
import * as mailer from "../src/utils/mailer";
import { REFRESH_TOKEN_SECRET, ACCESS_TOKEN_SECRET, USER_APP_URL } from "../src/config";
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
import Extraction from "../src/queues/document-extraction.queue";
import { Readable } from "node:stream";
import * as storage from "../src/utils/s3";
import CaseCopy from "../src/services/case-copy.service";
import { approvedHandoff } from "../src/markets/kr/approved-handoff";
import { sealDocumentNote } from "../src/repositories/document-note.repository";
import { sealIntakeField } from "../src/utils/intake-field-crypto";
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
  const fixtureFileIds: string[] = [];
  const copyObject = CaseCopy.copyObject;
  const enqueue = Extraction.enqueueMany;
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
    CaseCopy.copyObject = copyObject;
    Extraction.enqueueMany = enqueue;
    Object.assign(mailer, { sendEmail });
    USER_APP_URL.splice(0, USER_APP_URL.length, ...originalOrigins);
    Notifications.announceInBackground = announce;
    Briefs.generateInBackground = generate;
    await prisma.auditEvent.deleteMany({
      where: { actorId: { in: participantIds } },
    });
    await prisma.case.deleteMany({ where: { userId: { in: participantIds } } });
    await prisma.file.deleteMany({ where: { id: { in: [fileId, ...fixtureFileIds].filter(Boolean) } } });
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
    const retryFile = await prisma.file.create({data: {filename: "retry.pdf", s3Key: `kr-test/${suffix}-retry.pdf`}});
    fixtureFileIds.push(retryFile.id);
    const retryDoc = await prisma.document.create({ data: { caseId: sourceCase, userId: client, organizationId: org,
      name: "retry.pdf", fileId: retryFile.id, clientNote: sealDocumentNote("Accepted note"), noteDisposition: "ACCEPTED", clientNoteBy: "CLIENT" } });
    const failed = await prisma.document.create({ data: { caseId: sourceCase, userId: client, organizationId: org, name: "unreadable.pdf", ragStatus: "FAILED" } });
    const heldId = randomUUID();
    await prisma.clientEvidenceReference.create({ data: { id: heldId, caseId: sourceCase, label: sealIntakeField("Witness receipt", "ClientEvidenceReference.label", true) } });
    for (const title of ["Payment", "Receipt received"]) {
      await prisma.clientTimelineEvent.create({ data: { id: randomUUID(), caseId: sourceCase, origin: "CLIENT",
        context: sealIntakeField(JSON.stringify({ title, explanation: "Client description", date: "2026-03", datePrecision: "MONTH", approximate: true, disputed: false, people: [] }), "ClientTimelineEvent.context", true),
        links: { create: [{ kind: "DOCUMENT", itemId: original.id, position: 0 }, { kind: "REFERENCE", itemId: heldId, position: 1 }, { kind: "DOCUMENT", itemId: retryDoc.id, position: 2 }] } } });
    }
    Extraction.enqueueMany = () => {};
    let copyAttempts = 0;
    CaseCopy.copyObject = async key => { if (key === retryFile.s3Key) { copyAttempts++; throw new Error("Temporary failure"); } };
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
    });
    expect(copied.fileId).to.be.a("string").and.not.equal(fileId);
    fixtureFileIds.push(copied.fileId!);
    const snapshot = (await approvedHandoff(owned!, lawyer.userId))!;
    expect(snapshot.events).to.have.length(2);
    expect(snapshot.events[0]).to.include({ date: "2026-03", datePrecision: "MONTH", approximate: true });
    expect(snapshot.events[0].sourceIds).to.deep.equal(snapshot.events[1].sourceIds);
    expect(snapshot.sources.find(s => s.id === snapshot.events[0].sourceIds[0])?.documentId).to.equal(copied.id);
    expect(snapshot.sources.find(s => s.label === "Witness receipt")?.status).to.equal("HELD_ELSEWHERE");
    expect(snapshot.sources.find(s => s.label === unavailable.name)?.status).to.equal("MISSING");
    expect(snapshot.sources.find(s => s.label === failed.name)?.status).to.equal("INELIGIBLE");
    const retryItem = snapshot.sources.find(s => s.label === "retry.pdf")!;
    expect(retryItem).to.include({ status: "COPY_FAILED", note: "Accepted note", noteBy: "AI", documentId: null });
    await refused(approvedHandoff(owned!, other.userId), 404);
    await refused(approvedHandoff(owned!, other.userId, retryItem.id), 404);
    await refused(approvedHandoff(owned!, lawyer.userId, randomUUID()), 404);
    expect(copyAttempts).to.be.at.least(1);
    await prisma.document.update({ where: { id: retryDoc.id }, data: { clientNote: sealDocumentNote("Later correction") } });
    CaseCopy.copyObject = async () => {};
    await Promise.all([approvedHandoff(owned!, lawyer.userId, retryItem.id), approvedHandoff(owned!, lawyer.userId, retryItem.id)]);
    const afterRetry = (await approvedHandoff(owned!, lawyer.userId))!;
    expect(afterRetry.capturedAt).to.equal(snapshot.capturedAt);
    const repaired = afterRetry.sources.find(s => s.id === retryItem.id)!;
    expect(repaired).to.include({ note: "Accepted note", status: "AVAILABLE" });
    const repairedDocs = await prisma.document.findMany({ where: { caseId: owned!, copiedFromId: retryDoc.id } });
    expect(repairedDocs.map(d => d.id)).to.deep.equal([repaired.documentId]);
    fixtureFileIds.push(repairedDocs[0].fileId!);
    const pkg = await Lawyers.intakePackage(lawyer, id);
    expect(pkg.documents.map(d => d.id)).to.have.members([copied.id, repaired.documentId]);
    expect(pkg.documents.find(d => d.id === repaired.documentId)?.note).to.equal("Accepted note");
    const link = pkg.documents.find(d => d.id === copied.id)!.url!;
    expect(link).to.equal(`/api/auth/approved-original/${owned}/${copied.id}`);
    const getStream = storage.getOriginalStream;
    const cookies: string[] = [];
    for (const viewer of [lawyer, other]) {
      const token = jwt.sign({ userId: viewer.userId }, REFRESH_TOKEN_SECRET, { expiresIn: "10m" });
      await prisma.session.create({ data: { userId: viewer.userId, refreshToken: token, expiresAt: new Date(Date.now() + 600000) } });
      await prisma.user.update({ where: { id: viewer.userId }, data: { planChosenAt: new Date() } });
      cookies.push(`refreshToken=${token}`);
    }
    try {
      Object.assign(storage, { getOriginalStream: async (_: string, range?: string) => ({ body: Readable.from([Buffer.from(range ? "CD" : "ABCD")]), length: range ? 2 : 4, range: range ? "bytes 2-3/4" : undefined }) });
      await request(app).get(link).expect(401);
      await request(app).get(link).set("Cookie", cookies[1]).expect(404);
      const bytes = await request(app).get(link).set("Cookie", cookies[0]).set("Range", "bytes=2-3").expect(206);
      expect(bytes.headers["content-range"]).to.equal("bytes 2-3/4");
      expect(Buffer.from(bytes.body).toString()).to.equal("CD");
      await request(app).get(`${link}?download=1`).set("Cookie", cookies[0]).expect("Content-Disposition", /^attachment/).expect(200);
      await prisma.session.deleteMany({ where: { userId: lawyer.userId } });
      await request(app).get(link).set("Cookie", cookies[0]).expect(401);
    } finally { Object.assign(storage, { getOriginalStream: getStream }); }

    await refused(
      Documents.getById(copied.id, ownScope(other.userId), other.userId),
      404,
    );
    await refused(Documents.getById(copied.id, firmScope(org), client), 404);
    await Documents.delete(original.id, firmScope(org), client);
    expect(
      await prisma.file.findUniqueOrThrow({ where: { id: fileId } }),
    ).to.have.property("fileStatus", "FOR_DELETION");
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
  it("serves only existing lawyer copies on a pre-snapshot Korean engagement", async () => {
    const claim = await prisma.clientRequestClaim.findFirstOrThrow({ where: { requestId: id, lawyerId: lawyer.userId } });
    const matter = await prisma.case.create({ data: { userId: lawyer.userId, copiedFromCaseId: sourceCase, caseName: "Historical approved matter" } });
    const makeFile = async (suffixKey: string) => {
      const f = await prisma.file.create({ data: { s3Key: `historical/${suffix}/${suffixKey}`, filename: suffixKey } });
      fixtureFileIds.push(f.id);
      return f;
    };
    const submitted = await makeFile("approved.pdf");
    const later = await makeFile("replacement.pdf");
    const live = await prisma.document.create({ data: { userId: client, caseId: sourceCase, organizationId: org, name: "Replaced original", fileId: later.id,
      clientNote: sealDocumentNote("After approval"), clientNoteBy: "CLIENT" } });
    const copy = await prisma.document.create({ data: { userId: lawyer.userId, caseId: matter.id, name: "Original submitted", copiedFromId: live.id, fileId: submitted.id } });
    const newUpload = await prisma.document.create({ data: { userId: client, caseId: sourceCase, organizationId: org, name: "Later upload", fileId: later.id } });
    await prisma.document.create({ data: { userId: lawyer.userId, caseId: matter.id, name: "Lawyer added", fileId: later.id } });
    await prisma.clientRequestClaim.update({ where: { id: claim.id }, data: { lawyerCaseId: matter.id } });
    const originalStream = storage.getOriginalStream;
    try {
      const pkg = await Lawyers.intakePackage(lawyer, id);
      expect(pkg.documents.map(d => [d.id,d.name,d.note,d.noteBy])).to.deep.equal([[copy.id,copy.name,null,null]]);
      expect(await approvedHandoff(matter.id, lawyer.userId)).to.equal(null);
      const token = jwt.sign({ userId: lawyer.userId, fixture: "historical" }, REFRESH_TOKEN_SECRET, { expiresIn: "10m" });
      await prisma.session.create({ data: { userId: lawyer.userId, refreshToken: token, expiresAt: new Date(Date.now()+600000) } });
      const cookie = `refreshToken=${token}`;
      let storedKey = "";
      Object.assign(storage, { getOriginalStream: async (key: string) => { storedKey = key; return { body: Readable.from([Buffer.from("approved")]), length: 8 }; } });
      await request(app).get(pkg.documents[0].url!).set("Cookie",cookie).expect(200);
      expect(storedKey).to.equal(submitted.s3Key);
      for (const item of [live,newUpload]) await request(app).get(`/api/auth/approved-original/${matter.id}/${item.id}`).set("Cookie",cookie).expect(404);
      await refused(Lawyers.intakePackage(other,id),404);
    } finally {
      Object.assign(storage, { getOriginalStream: originalStream });
      await prisma.clientRequestClaim.update({ where: { id: claim.id }, data: { lawyerCaseId: claim.lawyerCaseId } });
    }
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
    // The worker can deliver another fixture's due emails on a shared development database.
    const recipientEmails = approvalEmails.filter(mail => mail.to === recipient.email);
    expect(recipientEmails).to.have.length(1);
    expect(recipientEmails[0]).to.include({ to: recipient.email, subject: bell.title, messageId: `<kr-approval-${bell.id}@ilovelawyer.com>` });
    expect(recipientEmails[0].text).to.contain(bell.message).and.to.contain(`https://kr-client.ilovelawyer.com${bell.link}`);
    expect(recipientEmails[0].text).not.to.contain(note);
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
    expect(await prisma.clientRequest.findUniqueOrThrow({ where: { id: request.id } })).to.include({ requestedOnly: true, requestedLawyerId: lawyer.userId });
    await refused(Lawyers.get(other, request.id), 404);
  });
  it("expires current and older named requests without widening their audience", async () => {
    const another = await createCase();
    const expiry = await submit(another);
    const later = new Date(Date.now() + 3 * 86400000);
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
    expect(await RequestRepo.expire(old.id, later)).to.deep.equal([]);
    expect((await Requests.get(client, old.id)).workflow).to.equal("LEGACY");
  });
});
