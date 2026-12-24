import { randomUUID } from "node:crypto";
import { expect } from "chai";
import axios from "axios";
import prisma from "../src/lib/prisma";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientCaseDeletionSvc from "../src/services/client-case-deletion.service";
import IntakeChatSvc from "../src/services/intake-chat.service";
import { strict as assert } from "node:assert";
import { purgeDueClientCases } from "../src/queues/client-case-deletion.queue";

// The due-date worker scans its whole database. Only exercise it on a dedicated local fixture.
const db = new URL(process.env.DATABASE_URL || "postgresql://localhost/disabled");
const isolated = ["localhost", "127.0.0.1"].includes(db.hostname) && /^\/qa_717_[a-z0-9_]+$/.test(db.pathname);
(isolated ? describe : describe.skip)("client case deletion", () => {
  it("lets only the owner undo, retries an unavailable remote, and preserves shared files", async () => {
    const userId = randomUUID(), id = randomUUID(), sibling = randomUUID(), shared = randomUUID(), exclusive = randomUUID();
    const tenant = await prisma.tenant.create({ data: { code: `fixture-${userId}`, name: "Fixture" } });
    await prisma.user.create({ data: { id: userId, role: "USER", username: userId, email: `${userId}@example.test` } });
    const org = await prisma.organization.create({ data: { name: "Fixture", slug: userId, createdById: userId, tenantId: tenant.id, isPersonal: true } });
    const workspace = { id: org.id, tenantCode: "UK" as const, role: "OWNER" as const };
    const lawyer = await prisma.user.create({ data: { role: "LAWYER", username: sibling, email: `${sibling}@example.test` } });
    const firm = await prisma.organization.create({ data: { name: "Lawyer fixture", slug: sibling, createdById: lawyer.id, tenantId: tenant.id } });
    const originalDelete = axios.delete, originalForget = IntakeChatSvc.forgetSession;
    const originalTargets = process.env.CASE_SESSION_ERASURE_TARGETS;
    try {
      await prisma.case.create({ data: { id, userId, organizationId: workspace.id, caseName: "Fixture" } });
      await prisma.case.create({ data: { id: sibling, userId: lawyer.id, organizationId: firm.id, copiedFromCaseId: id, caseName: "Lawyer copy" } });
      for (const fileId of [shared, exclusive]) await prisma.file.create({ data: { id: fileId, s3Key: `fixture/${fileId}` } });
      for (const [caseId, fileId] of [[id, shared], [sibling, shared], [id, exclusive]]) {
        const owner = caseId === sibling ? { userId: lawyer.id, organizationId: firm.id } : { userId, organizationId: workspace.id };
        await prisma.document.create({ data: { ...owner, caseId, fileId, name: "Fixture" } });
      }
      const request = await prisma.clientRequest.create({ data: { caseId: id, clientId: userId, consentVersion: "fixture", consentAcceptedAt: new Date(), status: "ENGAGED" } });
      await assert.rejects(() => ClientCaseDeletionSvc.deleteNow(workspace.id, userId, id), { code: "CASE_HAS_ACTIVE_ENGAGEMENT" });
      await prisma.clientRequest.update({ where: { id: request.id }, data: { status: "CLOSED" } });
      await ClientCaseSvc.remove(workspace, userId, id);
      const [pending] = await ClientCaseDeletionSvc.list(workspace.id, userId);
      expect(pending.clientPurgeAt!.getTime() - Date.now()).to.be.closeTo(30 * 86_400_000, 10000);
      expect(await ClientCaseDeletionSvc.list(workspace.id, randomUUID())).to.be.empty;
      await assert.rejects(() => ClientCaseDeletionSvc.restore(workspace.id, lawyer.id, id), /Case not found/);
      await ClientCaseDeletionSvc.restore(workspace.id, userId, id);
      expect(await ClientCaseDeletionSvc.list(workspace.id, userId)).to.be.empty;
      delete process.env.CASE_SESSION_ERASURE_TARGETS;
      // #273: no targets is a 503 the client can show, and the case stays scheduled and restorable.
      await assert.rejects(() => ClientCaseDeletionSvc.deleteNow(workspace.id, userId, id), { statusCode: 503, code: "CASE_ERASURE_UNAVAILABLE", message: /scheduled for deletion in 30 days/ });
      const [stillPending] = await ClientCaseDeletionSvc.list(workspace.id, userId);
      expect(stillPending.clientPurgeStarted).to.equal(false);
      expect(stillPending.clientPurgeAt!.getTime() - Date.now()).to.be.closeTo(30 * 86_400_000, 10000);
      // #913: Delete now again from Pending deletion says it's still pending, and the purge date stays put.
      await assert.rejects(() => ClientCaseDeletionSvc.deleteNow(workspace.id, userId, id), { statusCode: 503, code: "CASE_ERASURE_UNAVAILABLE", message: "We couldn't delete this case right now. It's still pending deletion. Try again later." });
      const [samePurgeDate] = await ClientCaseDeletionSvc.list(workspace.id, userId);
      expect(samePurgeDate.clientPurgeAt!.getTime()).to.equal(stillPending.clientPurgeAt!.getTime());
      expect(samePurgeDate.clientPurgeStarted).to.equal(false);
      // The hold passes; the daily run takes it from here.
      await prisma.case.update({ where: { id }, data: { clientPurgeAt: new Date(Date.now() - 1000) } });
      const workers: string[] = [];
      process.env.CASE_SESSION_ERASURE_TARGETS = "https://worker-a.test,https://worker-b.test";
      let workerBUnavailable = true;
      axios.delete = async (url: string, options) => {
        const worker = new URL(url).hostname;
        expect(options?.maxRedirects).to.equal(0);
        workers.push(worker);
        if (worker === "worker-b.test" && workerBUnavailable) throw new Error("offline");
        return { status: 204 } as never;
      };
      IntakeChatSvc.forgetSession = async () => {};
      await purgeDueClientCases(new Date(0));
      expect(workers).to.be.empty;
      await purgeDueClientCases();
      expect(await prisma.case.count({ where: { id } })).to.equal(1);
      // A failed erasure leaves it unstarted, so nothing is half-done for the next run.
      expect((await prisma.case.findUniqueOrThrow({ where: { id } })).clientPurgeStarted).to.equal(false);
      expect((await prisma.file.findUniqueOrThrow({ where: { id: exclusive } })).fileStatus).to.equal("ACTIVE");
      workerBUnavailable = false;
      await purgeDueClientCases();
      expect(workers).to.deep.equal(["worker-a.test", "worker-b.test", "worker-a.test", "worker-b.test"]);
      expect(await prisma.case.findUnique({ where: { id } })).to.be.null;
      expect((await prisma.file.findUniqueOrThrow({ where: { id: exclusive } })).fileStatus).to.equal("FOR_DELETION");
      expect((await prisma.file.findUniqueOrThrow({ where: { id: shared } })).fileStatus).to.equal("ACTIVE");
      expect(await prisma.document.count({ where: { caseId: sibling, organizationId: firm.id, userId: lawyer.id, fileId: shared } })).to.equal(1);

      // A purge that fails after it started (an open lawyer request here) hands the case back unstarted.
      const blocked = randomUUID();
      await prisma.case.create({ data: { id: blocked, userId, organizationId: workspace.id, caseName: "Blocked", clientPurgeAt: new Date(Date.now() - 1000) } });
      await prisma.clientRequest.create({ data: { caseId: blocked, clientId: userId, consentVersion: "fixture", consentAcceptedAt: new Date(), status: "ROUTED" } });
      await purgeDueClientCases();
      expect((await prisma.case.findUniqueOrThrow({ where: { id: blocked } })).clientPurgeStarted).to.equal(false);

      // Delete now, with every worker up: each erases once, and the case is gone straight away.
      const second = randomUUID();
      await prisma.case.create({ data: { id: second, userId, organizationId: workspace.id, caseName: "Second" } });
      workers.length = 0;
      await ClientCaseDeletionSvc.deleteNow(workspace.id, userId, second);
      expect(workers).to.deep.equal(["worker-a.test", "worker-b.test"]);
      expect(await prisma.case.findUnique({ where: { id: second } })).to.be.null;
    } finally {
      axios.delete = originalDelete;
      IntakeChatSvc.forgetSession = originalForget;
      if (originalTargets === undefined) delete process.env.CASE_SESSION_ERASURE_TARGETS;
      else process.env.CASE_SESSION_ERASURE_TARGETS = originalTargets;
      await prisma.document.deleteMany({ where: { userId: { in: [userId, lawyer.id] } } });
      await prisma.case.deleteMany({ where: { userId: { in: [userId, lawyer.id] } } });
      await prisma.file.deleteMany({ where: { id: { in: [shared, exclusive] } } });
      await prisma.organization.deleteMany({ where: { id: { in: [workspace.id, firm.id] } } });
      await prisma.user.deleteMany({ where: { id: { in: [userId, lawyer.id] } } });
      await prisma.tenant.deleteMany({ where: { id: tenant.id } });
    }
  });
});
