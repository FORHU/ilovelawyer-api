import { randomUUID } from "node:crypto";
import { expect } from "chai";
import axios from "axios";
import prisma from "../src/lib/prisma";
import ClientCaseSvc from "../src/services/client-case.service";
import ClientCaseDeletionSvc from "../src/services/client-case-deletion.service";
import IntakeChatSvc from "../src/services/intake-chat.service";

describe("client case deletion", () => {
  it("lets only the owner undo, retries an unavailable remote, and preserves shared files", async () => {
    const userId = randomUUID(), id = randomUUID(), sibling = randomUUID(), shared = randomUUID(), exclusive = randomUUID();
    const tenant = await prisma.tenant.create({ data: { code: `fixture-${userId}`, name: "Fixture" } });
    await prisma.user.create({ data: { id: userId, role: "USER", username: userId, email: `${userId}@example.test` } });
    const org = await prisma.organization.create({ data: { name: "Fixture", slug: userId, createdById: userId, tenantId: tenant.id, isPersonal: true } });
    const workspace = { id: org.id, tenantCode: "UK" as const, role: "OWNER" as const };
    const originalDelete = axios.delete, originalForget = IntakeChatSvc.forgetSession;
    try {
      for (const caseId of [id, sibling]) await prisma.case.create({ data: { id: caseId, userId, organizationId: workspace.id, caseName: "Fixture" } });
      for (const fileId of [shared, exclusive]) await prisma.file.create({ data: { id: fileId, s3Key: `fixture/${fileId}` } });
      for (const [caseId, fileId] of [[id, shared], [sibling, shared], [id, exclusive]]) {
        await prisma.document.create({ data: { userId, organizationId: workspace.id, caseId, fileId, name: "Fixture" } });
      }
      await ClientCaseSvc.remove(workspace, userId, id);
      const [pending] = await ClientCaseDeletionSvc.list(workspace.id, userId);
      expect(pending.clientPurgeAt!.getTime() - Date.now()).to.be.closeTo(30 * 86_400_000, 10000);
      expect(await ClientCaseDeletionSvc.list(workspace.id, randomUUID())).to.be.empty;
      await ClientCaseDeletionSvc.restore(workspace.id, userId, id);
      expect(await ClientCaseDeletionSvc.list(workspace.id, userId)).to.be.empty;
      axios.delete = async () => { throw new Error("offline"); };
      const failure = await ClientCaseDeletionSvc.deleteNow(workspace.id, userId, id).then(() => null, err => err);
      expect(failure?.message).to.equal("offline");
      axios.delete = async () => ({ status: 204 }) as never;
      IntakeChatSvc.forgetSession = async () => {};
      await ClientCaseDeletionSvc.purge(id, new Date());
      expect(await prisma.case.findUnique({ where: { id } })).to.be.null;
      expect((await prisma.file.findUniqueOrThrow({ where: { id: exclusive } })).fileStatus).to.equal("FOR_DELETION");
      expect((await prisma.file.findUniqueOrThrow({ where: { id: shared } })).fileStatus).to.equal("ACTIVE");
    } finally {
      axios.delete = originalDelete;
      IntakeChatSvc.forgetSession = originalForget;
      await prisma.document.deleteMany({ where: { userId } });
      await prisma.case.deleteMany({ where: { userId } });
      await prisma.file.deleteMany({ where: { id: { in: [shared, exclusive] } } });
      await prisma.organization.deleteMany({ where: { id: workspace.id } });
      await prisma.user.deleteMany({ where: { id: userId } });
      await prisma.tenant.deleteMany({ where: { id: tenant.id } });
    }
  });
});
