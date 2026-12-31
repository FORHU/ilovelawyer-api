import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { expect } from "chai";
import JSZip from "jszip";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import * as socket from "../src/lib/socket";
import * as s3 from "../src/utils/s3";
import loginToken from "../src/utils/loginToken";
import { KR_CONSULTATION_VERSION, KR_SHARING_VERSION } from "../src/markets/kr/consultation";
import ClientCaseSvc from "../src/services/client-case.service";
import EngagementEvidenceSvc from "../src/services/engagement-evidence.service";
import CaseOutlookAiSvc from "../src/services/case-outlook-ai.service";
import CaseSnapshotSvc from "../src/services/case-snapshot.service";
import CaseOutlookRepo from "../src/repositories/case-outlook.repository";
import ConsentSvc from "../src/services/consent.service";
import AiGenerationQueue, { type QueuedAiGenerationJob } from "../src/queues/ai-generation.queue";
import * as chatWonder from "../src/utils/chatWonder";
import { buildBriefDocument } from "../src/utils/case-brief-document";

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
        { id: lawyerId, username: lawyerId, email: `${lawyerId}@example.test`, role: "LAWYER", tenantId: tenant.id, extraAiAllowanceUsd: 25 },
        { id: otherLawyerId, username: otherLawyerId, email: `${otherLawyerId}@example.test`, role: "LAWYER", tenantId: tenant.id, extraAiAllowanceUsd: 25 },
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
    Object.assign(s3, { headOriginal: originalHead, getOriginalStream: originalStream });
    Object.assign(socket, { emitToUser: originalEmit });
    await prisma.caseOutlook.deleteMany({ where: { caseId: matterId } });
    await prisma.clientRequest.deleteMany({ where: { caseId } });
    await prisma.engagementEvidenceGrant.deleteMany({ where: { matterId } });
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
    const { grantId, canWithdraw, ...sharedAttachment } = sent.attachment;
    expect(grantId).to.be.a("string");
    expect(canWithdraw).to.equal(false);
    expect(left.body.items).to.deep.equal([sent.attachment]);
    expect(right.body.items).to.deep.equal([sharedAttachment]);
    expect((await request(app).get(`${lawyer()}/messages`).set(lawyerAuth(lawyerId)).expect(200)).body.data[0].attachment).to.deep.equal(sharedAttachment);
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

  it("uses only the pinned revision in saved Outlook and suppresses a racing result after withdrawal", async () => {
    const env = { ...process.env };
    const call = chatWonder.callChatWonderRest;
    const session = chatWonder.getChatWonderSessionId;
    const enqueue = AiGenerationQueue.enqueueLawyerAction;
    const assertMayRunAi = ConsentSvc.assertMayRunAi;
    const sourceFact = "Dock M accepted 731 units at 04:17.";
    const unrelatedFact = "Dock F accepted 20 units at 05:39.";
    let queued: QueuedAiGenerationJob | undefined;
    const actor = { side: "LAWYER" as const, tenantCode: "KR", userId: lawyerId, organizationId: null };
    try {
      process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS = "KR";
      process.env.ENGAGEMENT_EVIDENCE_WITHDRAWAL_TENANTS = "KR";
      await prisma.clientRequest.update({ where: { id: requestId }, data: { status: "ENGAGED" } });
      await prisma.document.update({ where: { id: documentId }, data: { name: "accepted-crate.txt", mimeType: "text/plain" } });
      version = "pinned-outlook-input";
      storage.set(version, Buffer.from(sourceFact));
      const picker = await request(app).get(`${client()}/evidence/eligible`).set(clientHeaders).expect(200);
      const expectedRevisionId = picker.body.items[0].revisionId;
      const send = (key: string, revision = expectedRevisionId) =>
        request(app).post(`${client()}/messages`).set(clientHeaders).set("Idempotency-Key", key)
          .send({ documentId, expectedRevisionId: revision }).expect(201);
      const { body: { attachment: shared } } = await send("outlook-source");
      expect(shared.canWithdraw).to.equal(true);
      expect((await send("outlook-source")).body.attachment.shareId).to.equal(shared.shareId);
      expect((await send("outlook-source-again")).body.attachment.grantId).to.equal(shared.grantId);
      version = "private-outlook-decoy";
      storage.set(version, Buffer.from("Do not expose Dock Z."));
      const studio = `/api/my-cases/${matterId}/studio-evidence`;
      expect((await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(200)).body.items
        .filter((row: { revisionId: string }) => row.revisionId === expectedRevisionId)).to.have.length(1);
      await prisma.engagementEvidenceGrant.updateMany({
        where: { matterId, id: { not: shared.grantId } }, data: { processingState: "FAILED" },
      });
      await EngagementEvidenceSvc.processNext();
      expect((await prisma.engagementEvidenceGrant.findUniqueOrThrow({ where: { id: shared.grantId } })).processingState).to.equal("READY");
      version = "unrelated-outlook-input";
      storage.set(version, Buffer.from(unrelatedFact));
      const secondPicker = await request(app).get(`${client()}/evidence/eligible`).set(clientHeaders).expect(200);
      const { body: { attachment: independent } } = await send("independent-source", secondPicker.body.items[0].revisionId);
      await EngagementEvidenceSvc.processNext();
      expect((await prisma.engagementEvidenceGrant.findUniqueOrThrow({ where: { id: independent.grantId } })).processingState).to.equal("READY");
      const unrelated = await CaseOutlookRepo.insert(matterId, {
        band: "UNCERTAIN", confidence: "LOW", rationale: "Unrelated synthetic result", drivers: [],
      });
      const withdraw = () => request(app)
        .post(`${client()}/evidence/${shared.shareId}/withdraw`).set(clientHeaders).send({ expectedGrantId: shared.grantId }).expect(204);
      let withdrawDuringDispatch = false;
      let sharedSourceWithdrawn = false;
      Object.assign(chatWonder, {
        getChatWonderSessionId: async () => "synthetic-session",
        callChatWonderRest: async (prompt: string) => {
          expect(prompt).to.include(unrelatedFact).and.not.include("Dock Z");
          if (sharedSourceWithdrawn) expect(prompt).not.to.include(sourceFact);
          else expect(prompt).to.include(sourceFact);
          if (withdrawDuringDispatch) await withdraw();
          return { response: JSON.stringify({
            band: "UNCERTAIN", confidence: "LOW", rationale: sharedSourceWithdrawn ? unrelatedFact : sourceFact,
            drivers: [{ label: unrelatedFact, direction: "HELPS", sourceDocId: independent.grantId }],
          }) };
        },
      });
      Object.assign(ConsentSvc, { assertMayRunAi: async () => {} });
      Object.assign(AiGenerationQueue, { enqueueLawyerAction: (job: QueuedAiGenerationJob) => { queued = job; } });
      const regenerate = `/api/my-cases/${matterId}/outlook/generate`;
      await request(app).post(regenerate).set(lawyerAuth(lawyerId)).expect((res) => { expect(res.status, JSON.stringify(res.body)).to.equal(202); });
      expect(queued?.sharedOutlookWorkspace).to.deep.equal({ organizationId: null, tenantCode: "KR" });
      await CaseOutlookAiSvc.runQueued(matterId, lawyerId, actor);
      const visible = await CaseOutlookRepo.visible(matterId, actor, 5);
      expect(visible[0].rationale).to.equal(sourceFact);
      expect(visible[0].evidenceGrants.map(edge => edge.grantId)).to.have.members([shared.grantId, independent.grantId]);
      const snapshot = () => request(app).get(`/api/my-cases/${matterId}/snapshot`).set(lawyerAuth(lawyerId)).expect(200);
      const priorSnapshot = await snapshot();
      expect(priorSnapshot.body.outlook.id).to.equal(visible[0].id);
      expect(priorSnapshot.body.outlook.sharedEvidence.map((source: { sourceId: string }) => source.sourceId))
        .to.have.members([shared.grantId, independent.grantId]);
      const assertLegacyReadersExcludeSharedOutlook = async () => {
        // Brief export and legacy analysis consumers call get without an evidence actor.
        const unscoped = await CaseSnapshotSvc.get(matterId, lawyerId);
        expect(unscoped.outlook?.id).to.equal(unrelated.id);
        expect(unscoped.outlookHistory.map(row => row.id)).to.deep.equal([unrelated.id]);
        expect(JSON.stringify(unscoped)).not.to.include(sourceFact).and.not.to.include(shared.grantId);
        expect(JSON.stringify(buildBriefDocument(unscoped))).not.to.include(sourceFact);
      };
      const assertSignedBriefExcludesSharedEvidence = async () => {
        const { uploadToS3 } = s3;
        let exported: Buffer | undefined;
        let exportFileId: string | undefined;
        Object.assign(s3, {
          uploadToS3: async (key: string, bytes: Buffer) => {
            expect(key).to.match(/^case-briefs\/.+\.docx$/);
            exported = bytes;
            return `https://example.test/${key}`;
          },
        });
        try {
          const path = `/api/my-cases/${matterId}/export?format=docx`;
          const denied = await request(app).get(path).set(lawyerAuth(otherLawyerId));
          expect([403, 404]).to.include(denied.status);
          expect(exported).to.be.undefined;
          const { body } = await request(app).get(path).set(lawyerAuth(lawyerId)).expect(200);
          exportFileId = body.file.id;
          const zip = await JSZip.loadAsync(exported!);
          const xml = await zip.file("word/document.xml")!.async("string");
          expect(xml).to.include("Lawyer matter");
          expect(xml).not.to.include(sourceFact).and.not.to.include(unrelatedFact).and.not.to.include("accepted-crate.txt");
        } finally {
          Object.assign(s3, { uploadToS3 });
          if (exportFileId) {
            await prisma.caseBriefExport.deleteMany({ where: { fileId: exportFileId } });
            await prisma.file.deleteMany({ where: { id: exportFileId } });
          }
        }
      };
      await assertLegacyReadersExcludeSharedOutlook();
      await assertSignedBriefExcludesSharedEvidence();
      process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS = "";
      expect((await snapshot()).body.outlook.id).to.equal(unrelated.id);
      process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS = "KR";
      expect((await CaseOutlookRepo.visible(matterId, { ...actor, userId: otherLawyerId }, 5)).map(row => row.id))
        .to.deep.equal([unrelated.id]);
      await prisma.caseOutlook.update({ where: { id: visible[0].id }, data: { inputFingerprint: null } });
      withdrawDuringDispatch = true;
      await request(app).post(regenerate).set(lawyerAuth(lawyerId)).expect((res) => { expect(res.status, JSON.stringify(res.body)).to.equal(202); });
      try {
        await CaseOutlookAiSvc.runQueued(matterId, lawyerId, actor);
        expect.fail("A withdrawn grant must prevent publication");
      } catch (error) {
        expect(error).to.have.property("statusCode", 404);
      }
      await withdraw();
      expect((await CaseOutlookRepo.visible(matterId, actor, 5)).map(row => row.id)).to.deep.equal([unrelated.id]);
      const nextSnapshot = await snapshot();
      expect(nextSnapshot.body.outlook.id).to.equal(unrelated.id);
      expect(nextSnapshot.body.outlookHistory.map((row: { id: string }) => row.id)).to.deep.equal([unrelated.id]);
      expect(await prisma.caseOutlook.count({ where: { caseId: matterId, sharedSourceTracked: true } })).to.equal(1);
      await request(app).get(`${lawyer()}/evidence/${shared.shareId}/file`).set(lawyerAuth(lawyerId)).expect(404);
      expect((await request(app).get(studio).set(lawyerAuth(lawyerId)).expect(200)).body.items.filter((row: { revisionId: string }) => row.revisionId === expectedRevisionId)).to.have.length(0);
      sharedSourceWithdrawn = true;
      withdrawDuringDispatch = false;
      await request(app).post(regenerate).set(lawyerAuth(lawyerId)).expect(202);
      await CaseOutlookAiSvc.runQueued(matterId, lawyerId, actor);
      const independentSnapshot = await snapshot();
      expect(independentSnapshot.body.outlook.rationale).to.equal(unrelatedFact);
      expect(independentSnapshot.body.outlook.sharedEvidence.map((source: { sourceId: string }) => source.sourceId))
        .to.deep.equal([independent.grantId]);
      expect(independentSnapshot.body.outlookHistory.map((row: { id: string }) => row.id)).not.to.include(visible[0].id);
      await assertLegacyReadersExcludeSharedOutlook();
      await assertSignedBriefExcludesSharedEvidence();
      process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS = "";
      expect((await snapshot()).body.outlook.id).to.equal(unrelated.id);
      process.env.ENGAGEMENT_STUDIO_OUTLOOK_TENANTS = "KR";
      expect((await snapshot()).body.outlookHistory.map((row: { id: string }) => row.id)).not.to.include(visible[0].id);

      // A stable key keeps pointing at the withdrawn generation, even after a new explicit Send.
      version = "pinned-outlook-input";
      const { body: { attachment: oldRetry } } = await send("outlook-source");
      expect(oldRetry).to.include({ grantId: shared.grantId, availability: "unavailable" });
      const { body: { attachment: replacement } } = await send("explicit-new-generation");
      expect(replacement.grantId).not.to.equal(shared.grantId);
      const revoke = (shareId: string, expectedGrantId: string) => request(app)
        .post(`${client()}/evidence/${shareId}/withdraw`).set(clientHeaders).send({ expectedGrantId });
      await revoke(replacement.shareId, shared.grantId).expect(409);
      await withdraw();
      const replacementFile = `${lawyer()}/evidence/${replacement.shareId}/file`;
      await request(app).get(replacementFile).set(lawyerAuth(lawyerId)).expect(200, sourceFact);

      const stream = s3.getOriginalStream;
      let blockedDuringRead = false;
      Object.assign(s3, {
        getOriginalStream: async (...args: Parameters<typeof stream>) => {
          const result = await stream(...args);
          if (args[2] === "pinned-outlook-input") {
            await revoke(replacement.shareId, replacement.grantId).expect(204);
            blockedDuringRead = true;
          }
          return result;
        },
      });
      try {
        await EngagementEvidenceSvc.processNext();
      } finally {
        Object.assign(s3, { getOriginalStream: stream });
      }
      expect(blockedDuringRead).to.equal(true);
      const withdrawn = await prisma.engagementEvidenceGrant.findUniqueOrThrow({ where: { id: replacement.grantId } });
      expect(withdrawn.withdrawnAt).not.to.equal(null);
      expect(withdrawn.extractedText).to.equal(null);
      await request(app).get(replacementFile).set(lawyerAuth(lawyerId)).expect(404);
      expect((await snapshot()).body.outlookHistory.map((row: { id: string }) => row.id)).not.to.include(visible[0].id);

      await prisma.caseOutlook.update({ where: { id: independentSnapshot.body.outlook.id }, data: { inputFingerprint: null } });
      let providerCalled = false;
      Object.assign(chatWonder, {
        getChatWonderSessionId: async () => {
          await revoke(independent.shareId, independent.grantId).expect(204);
          return "synthetic-session";
        },
        callChatWonderRest: async () => {
          providerCalled = true;
          return {};
        },
      });
      await request(app).post(regenerate).set(lawyerAuth(lawyerId)).expect(202);
      try {
        await CaseOutlookAiSvc.runQueued(matterId, lawyerId, actor);
        expect.fail("Withdrawal before dispatch must prevent the provider call");
      } catch (error) {
        expect(error).to.have.property("statusCode", 404);
      }
      expect(providerCalled).to.equal(false);
      expect((await snapshot()).body.outlookHistory.map((row: { id: string }) => row.id)).to.deep.equal([unrelated.id]);
      expect(await prisma.document.count({ where: { caseId } })).to.equal(1);
    } finally {
      Object.assign(chatWonder, { callChatWonderRest: call, getChatWonderSessionId: session });
      Object.assign(AiGenerationQueue, { enqueueLawyerAction: enqueue });
      Object.assign(ConsentSvc, { assertMayRunAi });
      for (const key of ["ENGAGEMENT_STUDIO_OUTLOOK_TENANTS", "ENGAGEMENT_EVIDENCE_WITHDRAWAL_TENANTS"]) {
        if (env[key] === undefined) delete process.env[key];
        else process.env[key] = env[key];
      }
    }
  });

  it("answers engaged: false, not 404, for an open matter with no client, and 404 for one the lawyer can't open (#1211)", async () => {
    const ownId = randomUUID();
    const copyId = randomUUID();
    const studioOf = (id: string) => `/api/my-cases/${id}/studio-evidence`;
    await prisma.case.createMany({ data: [
      { id: ownId, caseName: "Lawyer-made matter", userId: lawyerId, caseAreas: [] },
      { id: copyId, caseName: "Portfolio copy", userId: lawyerId, copiedFromCaseId: matterId, caseAreas: [] },
    ] });
    try {
      for (const id of [ownId, copyId]) {
        const empty = await request(app).get(studioOf(id)).set(lawyerAuth(lawyerId)).expect(200).expect("Cache-Control", "private, no-store");
        expect(empty.body).to.deep.equal({ items: [], nextCursor: null, engaged: false });
        await request(app).get(studioOf(id)).set(lawyerAuth(otherLawyerId)).expect(404);
        // A client account never reaches the lawyer routers (requireLawyer).
        await request(app).get(studioOf(id)).set(clientHeaders).expect(403);
      }
      await request(app).get(studioOf(randomUUID())).set(lawyerAuth(lawyerId)).expect(404);
    } finally {
      await prisma.case.deleteMany({ where: { id: { in: [ownId, copyId] } } });
    }
  });
});
