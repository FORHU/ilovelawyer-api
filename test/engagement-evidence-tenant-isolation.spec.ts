import { createHash, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { expect } from "chai";
import request from "supertest";
import app from "../src/app";
import prisma from "../src/lib/prisma";
import { CLIENT_REQUEST_DIRECT_CONSENT_VERSION } from "../src/constants/client-request.constants";
import { KR_CONSULTATION_VERSION, KR_SHARING_VERSION } from "../src/markets/kr/consultation";
import ClientCaseSvc from "../src/services/client-case.service";
import { sealField } from "../src/utils/field-crypto";
import loginToken from "../src/utils/loginToken";
import * as s3 from "../src/utils/s3";

const tenants = ["KR", "UK", "PH"] as const;
type Tenant = typeof tenants[number];
type Fixture = {
  clientId: string;
  lawyerId: string;
  sourceId: string;
  matterId: string;
  requestId: string;
  shareId: string;
  fileId: string;
  marker: string;
};
const flags = ["ENGAGEMENT_EVIDENCE_TENANTS", "ENGAGEMENT_STUDIO_EVIDENCE_TENANTS", "ENGAGEMENT_STUDIO_OUTLOOK_TENANTS"] as const;

describe("signed Studio evidence tenant isolation", function () {
  this.timeout(25000);
  const fixtures = new Map<Tenant, Fixture>();
  const storage = new Map<string, string>();
  const { headOriginal, getOriginalStream } = s3;
  const env = Object.fromEntries(flags.map(flag => [flag, process.env[flag]]));
  const lawyerAuth = (fixture: Fixture) => ({ Authorization: `Bearer ${loginToken(fixture.lawyerId).accessToken}` });
  const clientAuth = (fixture: Fixture, tenant: Tenant) => ({
    Authorization: `Bearer ${loginToken(fixture.clientId, false, tenant).accessToken}`,
    "X-Client-App": "user",
    "X-Client-Tenant": tenant,
  });
  const studio = (fixture: Fixture) => `/api/my-cases/${fixture.matterId}/studio-evidence`;
  const snapshot = (fixture: Fixture) => `/api/my-cases/${fixture.matterId}/snapshot`;

  before(async () => {
    for (const flag of flags) process.env[flag] = "KR,UK,PH";
    Object.assign(s3, {
      headOriginal: async (key: string, versionId?: string) => {
        const marker = storage.get(key);
        if (!marker || (versionId && versionId !== marker)) throw Object.assign(new Error("NoSuchVersion"), { $metadata: { httpStatusCode: 404 } });
        return { versionId: marker, length: Buffer.byteLength(marker) };
      },
      getOriginalStream: async (key: string, _range: string | undefined, versionId: string) => {
        const marker = storage.get(key);
        if (marker !== versionId) throw Object.assign(new Error("NoSuchVersion"), { $metadata: { httpStatusCode: 404 } });
        return { body: Readable.from([Buffer.from(marker)]), length: Buffer.byteLength(marker) };
      },
    });
    for (const code of tenants) {
      const tenant = await prisma.tenant.upsert({ where: { code }, update: {}, create: { code, name: code } });
      const clientId = randomUUID();
      const lawyerId = randomUUID();
      const marker = `private-${code}-${randomUUID()}`;
      await prisma.user.createMany({
        data: [
          { id: clientId, username: clientId, email: `${clientId}@example.test`, role: "USER", tenantId: tenant.id },
          { id: lawyerId, username: lawyerId, email: `${lawyerId}@example.test`, role: "LAWYER", tenantId: tenant.id },
        ],
      });
      const workspace = await ClientCaseSvc.workspaceFor(clientId, `Private ${code} client`);
      const source = await prisma.case.create({
        data: { caseName: "Client source", userId: clientId, organizationId: workspace.id, caseAreas: [] },
      });
      const matter = await prisma.case.create({
        data: { caseName: marker, userId: lawyerId, copiedFromCaseId: source.id, caseAreas: [] },
      });
      const key = `${marker}.txt`;
      storage.set(key, marker);
      const file = await prisma.file.create({ data: { filename: key, s3Key: key, fileUrl: "https://example.test/object" } });
      const document = await prisma.document.create({
        data: {
          caseId: source.id, organizationId: workspace.id, userId: clientId, fileId: file.id,
          name: key, mimeType: "text/plain", ragStatus: "READY",
        },
      });
      const revisionId = createHash("sha256").update(JSON.stringify([document.id, file.id, key, marker])).digest("hex");
      const consentVersion = code === "KR" ? KR_CONSULTATION_VERSION : `${CLIENT_REQUEST_DIRECT_CONSENT_VERSION}-selective-v2`;
      const engagement = await prisma.clientRequest.create({
        data: {
          caseId: source.id, clientId, requestedLawyerId: lawyerId, requestedOnly: true,
          status: "ENGAGED", consentVersion, consentAcceptedAt: new Date(), tenantId: tenant.id,
          ...(code === "UK" && { disclosure: sealField(JSON.stringify({
            lawyerId, summary: "", documentIds: [], transcript: [], conflictNames: [],
          }), "ClientRequest.disclosure", true) }),
          ...(code === "KR" && { sharingConsents: { create: [
            { lawyerId, purpose: "APPROVAL_CASE", version: KR_SHARING_VERSION },
            { lawyerId, purpose: "APPROVAL_SENSITIVE", version: KR_SHARING_VERSION },
          ] } }),
          claims: { create: { lawyerId, lawyerCaseId: matter.id, outcome: "ENGAGED", expiresAt: new Date() } },
        },
        include: { claims: true },
      });
      const grant = await prisma.engagementEvidenceGrant.create({
        data: {
          tenantCode: code, requestId: engagement.id, claimId: engagement.claims[0].id, matterId: matter.id,
          senderId: clientId, recipientId: lawyerId, revisionId, storageVersionId: marker, processingState: "READY",
        },
      });
      const message = await prisma.engagementMessage.create({
        data: { requestId: engagement.id, claimId: engagement.claims[0].id, documentId: document.id, authorId: clientId, side: "CLIENT", body: "" },
      });
      const share = await prisma.engagementEvidenceShare.create({
        data: {
          messageId: message.id, requestId: engagement.id, senderId: clientId, recipientId: lawyerId,
          consentVersion, revisionId, storageVersionId: marker, filename: key,
          contentType: "text/plain", idempotencyKey: marker, inputDigest: marker, grantId: grant.id, sourceFileId: file.id,
        },
      });
      await prisma.caseOutlook.create({
        data: {
          caseId: matter.id, band: "UNCERTAIN", confidence: "LOW", rationale: marker, drivers: [],
          sharedSourceTracked: true, evidenceGrants: { create: { grantId: grant.id } },
        },
      });
      fixtures.set(code, { clientId, lawyerId, sourceId: source.id, matterId: matter.id, requestId: engagement.id, shareId: share.id, marker, fileId: file.id });
    }
  });

  after(async () => {
    Object.assign(s3, { headOriginal, getOriginalStream });
    for (const flag of flags) {
      if (env[flag] === undefined) delete process.env[flag];
      else process.env[flag] = env[flag];
    }
    for (const fixture of fixtures.values()) {
      await prisma.clientRequest.delete({ where: { id: fixture.requestId } });
      await prisma.caseOutlook.deleteMany({ where: { caseId: fixture.matterId } });
      await prisma.engagementEvidenceGrant.deleteMany({ where: { matterId: fixture.matterId } });
      await prisma.case.deleteMany({ where: { id: { in: [fixture.sourceId, fixture.matterId] } } });
      await prisma.file.delete({ where: { id: fixture.fileId } });
      await prisma.organization.deleteMany({ where: { createdById: fixture.clientId } });
      await prisma.user.deleteMany({ where: { id: { in: [fixture.clientId, fixture.lawyerId] } } });
    }
  });

  it("allows own matter reads and keeps the PH Studio gate closed", async () => {
    for (const tenant of tenants) {
      const fixture = fixtures.get(tenant)!;
      const result = await request(app).get(snapshot(fixture)).set(lawyerAuth(fixture)).expect(200);
      const status = tenant === "PH" ? 404 : 200;
      expect(result.body.outlook?.rationale).to.equal(tenant === "PH" ? undefined : fixture.marker);
      const studioResponse = await request(app).get(studio(fixture)).set(lawyerAuth(fixture)).expect(status);
      if (tenant !== "PH") expect(studioResponse.body.items).to.have.length(1);
      const file = await request(app).get(`/api/client-requests/${fixture.requestId}/evidence/${fixture.shareId}/file`)
        .set(lawyerAuth(fixture)).expect(status);
      if (tenant !== "PH") expect(file.text).to.equal(fixture.marker);
    }
  });

  for (const from of tenants) for (const to of tenants) {
    if (from === to) continue;
    it(`denies ${from} actors access to ${to} Studio, receipts, bytes and Outlook`, async () => {
      const actor = fixtures.get(from)!;
      const target = fixtures.get(to)!;
      const lawyer = lawyerAuth(actor);
      const control = `/api/client-requests/${target.requestId}/evidence`;
      const client = `/api/client/lawyer-requests/${target.requestId}/evidence`;
      for (const path of [studio(target), snapshot(target), control, `${control}/${target.shareId}/file`]) {
        const denied = await request(app).get(path).set(lawyer).expect(404);
        expect(denied.text).not.to.include(target.marker);
      }
      await request(app).head(`${control}/${target.shareId}/file`).set(lawyer).expect(404);
      await request(app).get(`${control}/${target.shareId}/file`).set(lawyer).set("Range", "bytes=0-1").expect(404);
      await request(app).get(client).set(clientAuth(actor, from)).expect(404);
      await request(app).get(`${client}/${target.shareId}/file`).set(clientAuth(actor, from)).expect(404);
    });
  }
});
