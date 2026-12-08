import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import * as socket from "../src/lib/socket";
import * as s3 from "../src/utils/s3";
import loginToken from "../src/utils/loginToken";
import { KR_CONSULTATION_VERSION, KR_SHARING_VERSION } from "../src/markets/kr/consultation";
import ClientCaseSvc from "../src/services/client-case.service";

describe("versioned engagement evidence", function () {
  this.timeout(25000);
  const clientId = randomUUID();
  const lawyerId = randomUUID();
  const otherLawyerId = randomUUID();
  const caseId = randomUUID();
  const matterId = randomUUID();
  const documentId = randomUUID();
  const storageKey = "synthetic-evidence.png";
  const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
  const replacement = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
  const storage = new Map([["immutable-v1", original], ["new-unshared-v2", replacement]]);
  const originalEnv = process.env.ENGAGEMENT_EVIDENCE_TENANTS;
  const originalStudioEnv = process.env.ENGAGEMENT_STUDIO_EVIDENCE_TENANTS;
  const originalHead = s3.headOriginal;
  const originalStream = s3.getOriginalStream;
  const originalEmit = socket.emitToUser;
  let version: string | undefined = "immutable-v1";
  let fileId: string;
  let requestId: string;
  let reads: Array<{ key: string; range?: string; versionId?: string }> = [];
  let notifications: string[] = [];
  const client = () => `/api/client/lawyer-requests/${requestId}`;
  const lawyer = () => `/api/client-requests/${requestId}`;
  const clientHeaders = {
    Authorization: `Bearer ${loginToken(clientId, false, "KR").accessToken}`,
    "X-Client-App": "user",
    "X-Client-Tenant": "KR",
  };
  const lawyerAuth = (id: string) => ({ Authorization: `Bearer ${loginToken(id).accessToken}` });

  before(async () => {
    process.env.ENGAGEMENT_EVIDENCE_TENANTS = "KR";
    Object.assign(socket, { emitToUser: (_id: string, event: string) => notifications.push(event) });
    Object.assign(s3, {
      headOriginal: async (_key: string, requestedVersion = version) => {
        const bytes = requestedVersion && storage.get(requestedVersion);
        if (!bytes) throw Object.assign(new Error("NoSuchVersion"), { $metadata: { httpStatusCode: 404 } });
        return { versionId: requestedVersion, length: bytes.length };
      },
      getOriginalStream: async (key: string, range?: string, versionId?: string) => {
        reads.push({ key, range, versionId });
        const bytes = storage.get(versionId ?? version ?? "");
        if (!bytes) throw Object.assign(new Error("NoSuchVersion"), { $metadata: { httpStatusCode: 404 } });
        return { body: Readable.from([range ? bytes.subarray(1, 3) : bytes]),
          length: range ? 2 : bytes.length, range: range ? "bytes 1-2/5" : undefined };
      },
    });
    const tenant = await prisma.tenant.upsert({
      where: { code: "KR" }, update: {}, create: { code: "KR", name: "Korea" },
    });
    await prisma.user.createMany({
      data: [
        { id: clientId, username: clientId, email: `${clientId}@example.test`, role: "USER", tenantId: tenant.id },
        { id: lawyerId, username: lawyerId, email: `${lawyerId}@example.test`, role: "LAWYER", tenantId: tenant.id },
        { id: otherLawyerId, username: otherLawyerId, email: `${otherLawyerId}@example.test`, role: "LAWYER", tenantId: tenant.id },
      ],
    });
    const workspace = await ClientCaseSvc.workspaceFor(clientId, "Synthetic client");
    await prisma.case.createMany({
      data: [
        { id: caseId, caseName: "Private original", userId: clientId, organizationId: workspace.id, caseAreas: [] },
        { id: matterId, caseName: "Lawyer matter", userId: lawyerId, copiedFromCaseId: caseId, caseAreas: [] },
      ],
    });
    const file = await prisma.file.create({ data: { filename: "증거.png", s3Key: storageKey, fileUrl: "https://example.test/object" } });
    fileId = file.id;
    await prisma.document.create({
      data: { id: documentId, name: "증거.png", userId: clientId, caseId, organizationId: workspace.id,
        mimeType: "image/png", fileId, ragStatus: "READY" },
    });
    const row = await prisma.clientRequest.create({
      data: { caseId, clientId, requestedLawyerId: lawyerId, requestedOnly: true, consentVersion: KR_CONSULTATION_VERSION,
        consentAcceptedAt: new Date(), status: "ENGAGED",
        sharingConsents: { create: [
          { lawyerId, purpose: "APPROVAL_CASE", version: KR_SHARING_VERSION },
          { lawyerId, purpose: "APPROVAL_SENSITIVE", version: KR_SHARING_VERSION },
        ] },
        claims: { create: { lawyerId, lawyerCaseId: matterId, outcome: "ENGAGED", expiresAt: new Date() } },
      },
    });
    requestId = row.id;
  });

  after(async () => {
    if (originalEnv === undefined) delete process.env.ENGAGEMENT_EVIDENCE_TENANTS;
    else process.env.ENGAGEMENT_EVIDENCE_TENANTS = originalEnv;
    if (originalStudioEnv === undefined) delete process.env.ENGAGEMENT_STUDIO_EVIDENCE_TENANTS;
    else process.env.ENGAGEMENT_STUDIO_EVIDENCE_TENANTS = originalStudioEnv;
    Object.assign(s3, { headOriginal: originalHead, getOriginalStream: originalStream });
    Object.assign(socket, { emitToUser: originalEmit });
    await prisma.clientRequest.deleteMany({ where: { caseId } });
    await prisma.document.deleteMany({ where: { id: documentId } });
    if (fileId) await prisma.file.deleteMany({ where: { id: fileId } });
    await prisma.case.deleteMany({ where: { id: { in: [caseId, matterId] } } });
    await prisma.organization.deleteMany({ where: { createdById: clientId } });
    await prisma.user.deleteMany({ where: { id: { in: [clientId, lawyerId, otherLawyerId] } } });
  });

  it("pins the selected version across retries and role routes, and denies wrong or stale access", async () => {
    const thread = await request(app).get(`${client()}/messages`).set(clientHeaders).expect(200);
    expect(thread.body.evidenceSharing).to.equal(true);
    const picker = await request(app).get(`${client()}/evidence/eligible`).set(clientHeaders).expect(200);
    const { revisionId } = picker.body.items[0];
    expect(picker.body.items[0]).to.include({ documentId, filename: "증거.png" });
    await request(app).post(`${client()}/messages`).set(clientHeaders).send({ documentId, expectedRevisionId: revisionId }).expect(400);
    const send = (key: string, expectedRevisionId = revisionId, body?: string) => request(app).post(`${client()}/messages`)
      .set(clientHeaders).set("Idempotency-Key", key).send({ documentId, expectedRevisionId, body });
    await send("stale", "0".repeat(64)).expect(409);
    const sent = (await send("retry").expect(201)).body;
    expect((await send("retry").expect(201)).body).to.deep.equal(sent);
    await send("retry", revisionId, "different").expect(409);
    expect(notifications.filter(event => event === "engagement:message")).to.have.length(1);
    const shareId = sent.attachment.shareId;
    const path = `/evidence/${shareId}/file`;
    const left = await request(app).get(`${client()}/evidence`).set(clientHeaders).expect(200);
    const right = await request(app).get(`${lawyer()}/evidence`).set(lawyerAuth(lawyerId)).expect(200);
    expect(left.body.items).to.deep.equal(right.body.items);
    expect((await request(app).get(`${lawyer()}/messages`).set(lawyerAuth(lawyerId)).expect(200)).body.data[0].attachment).to.deep.equal(sent.attachment);
    await request(app).head(`${client()}${path}`).set(clientHeaders).expect(200).expect("Content-Length", String(original.length));
    const downloaded = await request(app).get(`${lawyer()}${path}?download=1`).set(lawyerAuth(lawyerId)).expect(200);
    expect(downloaded.body).to.deep.equal(original);
    await request(app).get(`${lawyer()}${path}`).set(lawyerAuth(lawyerId)).set("Range", "bytes=1-2").expect(206);
    expect(reads).to.deep.equal([
      { key: storageKey, range: undefined, versionId: "immutable-v1" },
      { key: storageKey, range: "bytes=1-2", versionId: "immutable-v1" },
    ]);
    await request(app).get(`${lawyer()}${path}`).set(lawyerAuth(otherLawyerId)).expect(404);
    await request(app).get(`${client()}${path}`).set({ ...clientHeaders, "X-Client-Tenant": "PH" }).expect(401);
    version = "new-unshared-v2";
    expect((await request(app).get(`${lawyer()}${path}`).set(lawyerAuth(lawyerId)).expect(200)).body).to.deep.equal(original);
    expect((await send("retry").expect(201)).body).to.deep.equal(sent);
    await send("already-replaced").expect(409);
    expect(reads[2]).to.deep.equal({ key: storageKey, range: undefined, versionId: "immutable-v1" });
    storage.delete("immutable-v1");
    await request(app).get(`${lawyer()}${path}`).set(lawyerAuth(lawyerId)).expect(404);
    expect((await send("retry").expect(201)).body.attachment).to.include({ availability: "unavailable", filename: null });
    expect(reads).to.have.length(3);
    storage.set("immutable-v1", original);
    await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "CLOSED" } });
    await request(app).get(`${lawyer()}${path}`).set(lawyerAuth(lawyerId)).expect(404);
  });

  it("shows only authorized, available explicit revisions on the linked matter", async () => {
    await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "ENGAGED" } });
    version = "new-unshared-v2";
    const studio = `/api/my-cases/${matterId}/studio-evidence`;
    delete process.env.ENGAGEMENT_STUDIO_EVIDENCE_TENANTS;
    await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(404);
    process.env.ENGAGEMENT_STUDIO_EVIDENCE_TENANTS = "KR";
    await request(app).get(studio).set(lawyerAuth(otherLawyerId)).expect(404);
    await request(app).get(`/api/my-cases/${caseId}/studio-evidence`).set(lawyerAuth(lawyerId)).expect(404);
    const picker = await request(app).get(`${client()}/evidence/eligible`).set(clientHeaders).expect(200);
    const { revisionId } = picker.body.items[0];
    const pending = await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(200);
    expect(pending.body.items.some((row: { revisionId: string }) => row.revisionId === revisionId)).to.equal(false);
    for (const key of ["studio-share", "studio-share-again"]) {
      await request(app).post(`${client()}/messages`).set(clientHeaders).set("Idempotency-Key", key)
        .send({ documentId, expectedRevisionId: revisionId }).expect(201);
    }
    const result = await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(200).expect("Cache-Control", "private, no-store");
    const matching = result.body.items.filter((row: { revisionId: string }) => row.revisionId === revisionId);
    expect(matching).to.have.length(1);
    expect(matching[0]).to.include({ requestId, revisionId, availability: "available" });
    expect(await prisma.document.count({ where: { caseId: matterId } })).to.equal(0);
    version = "immutable-v1";
    await request(app).get(`${lawyer()}/evidence/${matching[0].shareId}/file`).set(lawyerAuth(lawyerId)).expect(200)
      .expect(response => expect(response.body).to.deep.equal(replacement));
    storage.delete("new-unshared-v2");
    const missing = await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(200);
    expect(missing.body.items.some((row: { revisionId: string }) => row.revisionId === revisionId)).to.equal(false);
    storage.set("new-unshared-v2", replacement);
    await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "CLOSED" } });
    await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(404);
  });

  it("omits file actions when the engagement closes during Send response preparation", async () => {
    await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "ENGAGED" } });
    const picker = await request(app).get(`${client()}/evidence/eligible`).set(clientHeaders).expect(200);
    const head = s3.headOriginal;
    let count = 0;
    let signalProjection = () => {};
    let resumeProjection = () => {};
    const projectionStarted = new Promise<void>(resolve => { signalProjection = resolve; });
    const projectionReleased = new Promise<void>(resolve => { resumeProjection = resolve; });
    Object.assign(s3, {
      headOriginal: async (key: string, versionId?: string) => {
        if (versionId && ++count === 2) {
          signalProjection();
          await projectionReleased;
        }
        return head(key, versionId);
      },
    });
    const retryKey = "close-during-send-response";
    const send = request(app).post(`${client()}/messages`).set(clientHeaders).set("Idempotency-Key", retryKey)
      .send({ documentId, expectedRevisionId: picker.body.items[0].revisionId })
      .expect(201).timeout(10000).then(response => response);
    try {
      await Promise.race([projectionStarted, send.then(() => { throw new Error("Send skipped response projection"); })]);
      await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "CLOSED" } });
    } finally {
      resumeProjection();
      Object.assign(s3, { headOriginal: head });
    }
    const sent = await send;
    expect(sent.body.attachment).to.equal(null);
    const share = await prisma.engagementEvidenceShare.findFirstOrThrow({
      where: { requestId, idempotencyKey: retryKey },
    });
    await request(app).get(`${lawyer()}/evidence/${share.id}/file`).set(lawyerAuth(lawyerId)).expect(404);
  });
});
