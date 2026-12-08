import { expect } from "chai";
import { randomUUID } from "crypto";
import express from "express";
import { after, before, describe, it } from "mocha";
import request from "supertest";
import prisma from "../src/lib/prisma";
import * as socket from "../src/lib/socket";
import errorHandler from "../src/middleware/error-handler.middleware";
import Extraction from "../src/queues/document-extraction.queue";
import ClientRequestRepo from "../src/repositories/client-request.repository";
import clientRoutes from "../src/routes/client.route";
import ClientCaseSvc from "../src/services/client-case.service";
import loginToken from "../src/utils/loginToken";
import { deleteFromS3 } from "../src/utils/s3";

// Run on a migrated disposable Postgres and a local MinIO bucket with CONFIRM_RECEIPT_FIXTURE=1.
// Run this spec directly, without the default suite's S3 head double.
(process.env.CONFIRM_RECEIPT_FIXTURE === "1" ? describe : describe.skip)("client batch confirm receipts (signed local uploads)", function () {
  this.timeout(30000);
  const app = express().use(express.json()).use("/api/client", clientRoutes).use(errorHandler);
  const bytes = Buffer.from("%PDF-1.4\nsynthetic pdf\n");
  const files: string[] = [];
  const queued: string[] = [];
  const events: string[] = [];
  const originalQueue = Extraction.enqueueMany;
  const originalEmit = socket.emitToUser;
  const originalEngaged = ClientRequestRepo.findEngagedLawyerForCase;

  async function client(site: string) {
    const tenant = await prisma.tenant.upsert({ where: { code: site }, create: { code: site, name: site }, update: {} });
    const username = `confirm-${randomUUID()}`;
    const user = await prisma.user.create({ data: { username, email: `${username}@fixture.invalid`, role: "USER", tenantId: tenant.id } });
    const ws = await ClientCaseSvc.workspaceFor(user.id, username);
    const makeCase = () => prisma.case.create({ data: { userId: user.id, organizationId: ws.id, caseName: "Fixture" } });
    return { userId: user.id, workspaceId: ws.id, caseId: (await makeCase()).id, makeCase, token: loginToken(user.id).accessToken };
  }
  type Actor = Awaited<ReturnType<typeof client>>;
  let me: Actor, other: Actor;
  const post = (who: Actor, caseId: string, action: string) =>
    request(app).post(`/api/client/cases/${caseId}/uploads/${action}`).set("Authorization", `Bearer ${who.token}`);
  async function presign(who: Actor, caseId: string, name: string) {
    const contentType = "application/pdf";
    const fileSize = bytes.length;
    const signed = await post(who, caseId, "presign").send({ files: [{ filename: name, contentType, fileSize }] }).expect(200);
    const { key, uploadUrl } = signed.body.items[0] as { key: string; uploadUrl: string };
    files.push(key);
    return { item: { key, name, fileSize, contentType }, put: () => fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: bytes }) };
  }
  const confirm = (who: Actor, caseId: string, items: unknown[], key?: string, rest = {}) => {
    const req = post(who, caseId, "confirm");
    if (key !== undefined) req.set("Idempotency-Key", key);
    return req.send({ items, ...rest });
  };

  before(async () => {
    for (const endpoint of [process.env.DATABASE_URL, process.env.AWS_S3_ENDPOINT]) {
      expect(["127.0.0.1", "localhost"]).to.include(new URL(endpoint!).hostname);
    }
    me = await client("KR");
    other = await client("UK");
    Extraction.enqueueMany = ids => { queued.push(...ids); };
    ClientRequestRepo.findEngagedLawyerForCase = async () => ({
      lawyerId: "fixture-lawyer", requestId: "fixture-request", client: { id: me.userId, name: "Fixture" },
      consentVersion: "fixture", requestedLawyerId: null, selectiveDisclosure: false,
    });
    Object.assign(socket, { emitToUser: (_user: string, _event: string, payload: { documentId: string }) => events.push(payload.documentId) });
  });
  after(async () => {
    Extraction.enqueueMany = originalQueue;
    Object.assign(socket, { emitToUser: originalEmit });
    ClientRequestRepo.findEngagedLawyerForCase = originalEngaged;
    for (const key of files) await deleteFromS3(key);
    for (const actor of [me, other].filter(Boolean)) {
      await prisma.documentUploadGrant.deleteMany({ where: { userId: actor.userId } });
      await prisma.case.deleteMany({ where: { organizationId: actor.workspaceId } });
      await prisma.organization.delete({ where: { id: actor.workspaceId } });
      await prisma.user.delete({ where: { id: actor.userId } });
    }
    await prisma.file.deleteMany({ where: { s3Key: { in: files } } });
  });

  it("converges concurrent requests, snapshots the ordered DTO and rechecks access on replay", async () => {
    const key = randomUUID();
    const batch = await Promise.all(["letter.pdf", "letter.pdf"].map(name => presign(me, me.caseId, name)));
    for (const file of batch) expect((await file.put()).ok).to.equal(true);
    const items = batch.map(f => f.item);
    const replies = await Promise.all(Array.from({ length: 6 }, () => confirm(me, me.caseId, items, key).expect(201)));
    const result = replies[0].body;
    expect(result).to.have.length(2);
    for (const res of replies) expect(res.body).to.deep.equal(result);
    const ids = result.map((doc: { id: string }) => doc.id);
    expect(queued).to.deep.equal(ids);
    expect(events).to.deep.equal(ids);
    expect(await prisma.document.count({ where: { caseId: me.caseId } })).to.equal(2);
    expect(await prisma.clientUploadReceipt.count({ where: { caseId: me.caseId } })).to.equal(1);
    await prisma.document.updateMany({ where: { id: { in: ids } }, data: { ragStatus: "READY" } });
    const normalized = items.map(i => ({ folderId: null, fileSize: String(i.fileSize), name: i.name, key: i.key, contentType: i.contentType }));
    expect((await confirm(me, me.caseId, normalized, key).expect(201)).body).to.deep.equal(result);
    expect(queued).to.deep.equal(ids);
    expect(events).to.deep.equal(ids);
    for (const patch of [{ key: "another" }, { name: "new.pdf" }, { fileSize: 85 }, { contentType: "text/plain" },
      { folderId: "other-folder" }, { category: "Evidence" }, { documentType: "letter" }]) {
      const changed = [{ ...items[0], ...patch }, items[1]];
      expect((await confirm(me, me.caseId, changed, key).expect(409)).body.code).to.equal("IDEMPOTENCY_CONFLICT");
    }
    for (const rest of [{ caseId: "changed" }, { consultationId: "changed" }]) {
      expect((await confirm(me, me.caseId, items, key, rest).expect(409)).body.code).to.equal("IDEMPOTENCY_CONFLICT");
    }
    await confirm(me, me.caseId, [...items].reverse(), key).expect(409);
    await prisma.document.update({ where: { id: ids[0] }, data: { status: "ARCHIVED" } });
    await confirm(me, me.caseId, items, key).expect(404);
    await prisma.document.update({ where: { id: ids[0] }, data: { status: "ACTIVE" } });
    const denied = await confirm(other, me.caseId, items, key).expect(404);
    expect(denied.text).not.to.include(key);
    expect(denied.text).not.to.include(ids[0]);
    await confirm(other, other.caseId, items, key).expect(400);
    const own = await presign(other, other.caseId, "letter.pdf");
    expect((await own.put()).ok).to.equal(true);
    await confirm(other, other.caseId, [own.item], key).expect(201);
    const secondCase = (await me.makeCase()).id;
    const fresh = await presign(me, secondCase, "letter.pdf");
    expect((await fresh.put()).ok).to.equal(true);
    await confirm(me, secondCase, [fresh.item], key).expect(201);
    await prisma.case.update({ where: { id: me.caseId }, data: { clientPurgeAt: new Date() } });
    try {
      await confirm(me, me.caseId, items, key).expect(404);
    } finally {
      await prisma.case.update({ where: { id: me.caseId }, data: { clientPurgeAt: null } });
    }
  });

  it("rolls back the losing batch when different valid grants race with one key", async () => {
    const caseId = (await me.makeCase()).id;
    const files = await Promise.all(["one.pdf", "two.pdf"].map(name => presign(me, caseId, name)));
    for (const file of files) expect((await file.put()).ok).to.equal(true);
    const key = randomUUID();
    const replies = await Promise.all(files.map(f => confirm(me, caseId, [f.item], key)));
    expect(replies.map(r => r.status).sort()).to.deep.equal([201, 409]);
    const loser = replies.findIndex(r => r.status === 409);
    expect(replies[loser].body.code).to.equal("IDEMPOTENCY_CONFLICT");
    expect(await prisma.document.count({ where: { caseId } })).to.equal(1);
    expect(await prisma.file.count({ where: { s3Key: files[loser].item.key } })).to.equal(0);
    await confirm(me, caseId, [files[loser].item], randomUUID()).expect(201);
  });

  it("leaves failed attempts retryable and preserves no-header grant consumption", async () => {
    const caseId = (await me.makeCase()).id;
    const key = randomUUID();
    const { item, put } = await presign(me, caseId, "retry.pdf");
    await confirm(me, caseId, [item], key).expect(409); // object still missing
    expect((await put()).ok).to.equal(true);
    for (const patch of [{ name: "different.pdf" }, { contentType: "text/plain" }, { fileSize: 0 }]) {
      await confirm(me, caseId, [{ ...item, ...patch }], key).expect(400);
    }
    await confirm(me, caseId, [{ ...item, folderId: "missing" }], key).expect(404);
    await confirm(me, me.caseId, [item], key).expect(400);
    await prisma.documentUploadGrant.update({ where: { key: item.key }, data: { userId: other.userId } });
    await confirm(me, caseId, [item], key).expect(400);
    await prisma.documentUploadGrant.update({ where: { key: item.key }, data: { userId: me.userId, cancelledAt: new Date() } });
    await confirm(me, caseId, [item], key).expect(400);
    await prisma.documentUploadGrant.update({ where: { key: item.key }, data: { cancelledAt: null, expiresAt: new Date(0) } });
    await confirm(me, caseId, [item], key).expect(400);
    expect(await prisma.clientUploadReceipt.count({ where: { caseId } })).to.equal(0);
    const fresh = await presign(me, caseId, "retry.pdf");
    expect((await fresh.put()).ok).to.equal(true);
    await confirm(me, caseId, [fresh.item], key).expect(201);
    await confirm(me, caseId, [fresh.item], key).expect(201);
    await confirm(me, caseId, [fresh.item]).expect(400);
    const legacy = await presign(me, caseId, "retry.pdf");
    expect((await legacy.put()).ok).to.equal(true);
    await confirm(me, caseId, [legacy.item]).expect(201);
    await confirm(me, caseId, [legacy.item]).expect(400);
    expect(await prisma.clientUploadReceipt.count({ where: { caseId } })).to.equal(1);
  });

  it("keeps the single-file client endpoint's 201 object and one-use grant", async () => {
    const caseId = (await me.makeCase()).id;
    const path = `/api/client/cases/${caseId}/documents`;
    const auth = `Bearer ${me.token}`;
    const name = "single.pdf", fileSize = bytes.length, contentType = "application/pdf";
    const signed = await request(app).post(`${path}/presign`).set("Authorization", auth)
      .send({ filename: name, fileSize, contentType }).expect(200);
    files.push(signed.body.key);
    expect((await fetch(signed.body.uploadUrl, { method: "PUT", headers: { "Content-Type": contentType }, body: bytes })).ok).to.equal(true);
    const submit = () => request(app).post(path).set("Authorization", auth).set("Idempotency-Key", "legacy-single")
      .send({ key: signed.body.key, name, fileSize, contentType });
    expect((await submit().expect(201)).body).to.include({ name, status: "PENDING" });
    await submit().expect(400);
    expect(await prisma.clientUploadReceipt.count({ where: { caseId } })).to.equal(0);
  });
});
