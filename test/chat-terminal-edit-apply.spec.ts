/** Apply / Dismiss / Undo on a Terminal edit the case chat proposed, through the real routes and
 * pane services against local Postgres: the write is the pane's own (its change-log row tagged
 * with the reply), a stale or repeated click is refused, and only the case's own chat may apply. */
import { randomUUID } from "node:crypto";
import { expect } from "chai";
import { after, before, describe, it } from "mocha";
import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { ACCESS_TOKEN_SECRET } from "../src/config";
import prisma from "../src/lib/prisma";
import errorHandler from "../src/middleware/error-handler.middleware";
import chatRouter from "../src/routes/chat.route";
import ChatRepo from "../src/repositories/chat.repository";
import ChatTerminalEditSvc from "../src/services/chat-terminal-edit.service";
import SecurityAuditSvc from "../src/services/security-audit.service";
import type { ProposedEdit } from "../src/types/proposed-edit";

describe("Chat-proposed Terminal edits: Apply, Dismiss, Undo (local Postgres)", () => {
  const app = express().use(express.json()).use("/api/chat", chatRouter).use(errorHandler);
  let lawyerId: string;
  let otherId: string;
  let caseId: string;
  let consultationId: string;
  let privateConsultationId: string;
  const auth = (userId: string) => `Bearer ${jwt.sign({ userId }, ACCESS_TOKEN_SECRET)}`;
  const card = (messageId: string, action: "apply" | "dismiss" | "undo", userId = lawyerId, consultation = consultationId) =>
    request(app)
      .post(`/api/chat/consultations/${consultation}/messages/${messageId}/proposed-edit/${action}`)
      .set("Authorization", auth(userId))
      .set("X-Organization-Id", `user:${lawyerId}`);

  /** A reply in `consultation` carrying `proposal`, as the chat job would have saved it. */
  async function replyWith(proposal: ProposedEdit, consultation = consultationId) {
    const ask = await ChatRepo.createMessage(consultation, "user", "please change it", lawyerId);
    const reply = await ChatRepo.createMessage(consultation, "assistant", "A card below offers the change.", undefined, ask.id);
    await ChatTerminalEditSvc.save(reply.id, caseId, proposal);
    return reply.id;
  }
  const witnessEdit = (itemId: string, changes: ProposedEdit["changes"], label = "M. Reyes"): ProposedEdit => ({
    version: 1,
    target: "witness",
    pane: "witnesses",
    kind: "witness",
    action: "edited",
    itemId,
    label,
    changes,
  });

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, update: {}, create: { code: "PH", name: "Philippines" } });
    const handle = `chat-edit-${randomUUID()}`;
    lawyerId = (await prisma.user.create({ data: { email: `${handle}@example.test`, username: handle, role: "LAWYER", tenantId: tenant.id } })).id;
    otherId = (await prisma.user.create({ data: { email: `${handle}-o@example.test`, username: `${handle}-o`, role: "LAWYER", tenantId: tenant.id } })).id;
    caseId = (await prisma.case.create({ data: { userId: lawyerId, caseName: "Reyes v. Acme Corp." } })).id;
    consultationId = (await prisma.consultation.create({ data: { userId: lawyerId, caseId, title: "Witness review" } })).id;
    privateConsultationId = (await prisma.consultation.create({ data: { userId: lawyerId, title: "My notes" } })).id;
  });

  after(async () => {
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.consultation.deleteMany({ where: { id: { in: [consultationId, privateConsultationId] } } });
    await prisma.user.deleteMany({ where: { id: { in: [lawyerId, otherId] } } });
  });

  it("applies an edit through the pane's own service, tagged with the reply, and undoes it", async () => {
    const w = await prisma.witness.create({ data: { caseId, name: "M. Reyes", role: "Supervisor" } });
    const messageId = await replyWith(witnessEdit(w.id, [{ field: "status", from: "OUTSTANDING", to: "ADVERSE" }]));

    const applied = await card(messageId, "apply").expect(200);
    expect(applied.body).to.include({ status: "applied", action: "edited", itemId: w.id });
    expect((await prisma.witness.findUniqueOrThrow({ where: { id: w.id } })).status).to.equal("ADVERSE");
    const logged = await prisma.caseManualEdit.findMany({ where: { caseId, itemId: w.id } });
    expect(logged).to.have.length(1);
    expect(logged[0]).to.include({ action: "edited", sourceMessageId: messageId, actorId: lawyerId });

    // A second click (or a second person) can't apply it again.
    await card(messageId, "apply").expect(409);

    const listed = await ChatRepo.listMessagesByConsultation(consultationId);
    expect(listed.find((m) => m.id === messageId)?.proposedEdit).to.deep.include({ status: "applied", target: "witness" });

    const undone = await card(messageId, "undo").expect(200);
    expect(undone.body.status).to.equal("undone");
    expect((await prisma.witness.findUniqueOrThrow({ where: { id: w.id } })).status).to.equal("OUTSTANDING");
    // Undone within the collapse window: the edit undid itself, so History shows nothing for it.
    expect(await prisma.caseManualEdit.count({ where: { caseId, itemId: w.id, action: "edited" } })).to.equal(0);
    await card(messageId, "undo").expect(409);
  });

  it("refuses an edit whose item changed after it was proposed, and leaves it to try again", async () => {
    const w = await prisma.witness.create({ data: { caseId, name: "J. Santos", status: "READY" } });
    const messageId = await replyWith(witnessEdit(w.id, [{ field: "status", from: "OUTSTANDING", to: "ADVERSE" }], "J. Santos"));
    const refused = await card(messageId, "apply").expect(409);
    expect(refused.body.message ?? refused.text).to.match(/changed since/);
    expect((await prisma.witness.findUniqueOrThrow({ where: { id: w.id } })).status).to.equal("READY");
    expect((await prisma.messageProposedEdit.findUniqueOrThrow({ where: { messageId } })).status).to.equal("proposed");
    expect((await card(messageId, "dismiss").expect(200)).body.status).to.equal("dismissed");
    await card(messageId, "apply").expect(409);
  });

  it("adds an item and removes it again on Undo", async () => {
    const messageId = await replyWith({
      version: 1,
      target: "finding.WEAKNESS",
      pane: "weaknesses",
      kind: "finding",
      action: "added",
      itemId: null,
      label: "No written warning",
      changes: [
        { field: "label", from: null, to: "No written warning" },
        { field: "tag", from: null, to: "MATERIAL" },
      ],
    });
    const applied = await card(messageId, "apply").expect(200);
    const created = await prisma.caseFinding.findUniqueOrThrow({ where: { id: applied.body.appliedItemId } });
    expect(created).to.include({ caseId, category: "WEAKNESS", label: "No written warning", tag: "MATERIAL" });
    expect(await prisma.caseManualEdit.findFirst({ where: { itemId: created.id, action: "added" } })).to.include({ pane: "weaknesses", sourceMessageId: messageId });
    await card(messageId, "undo").expect(200);
    expect(await prisma.caseFinding.findUnique({ where: { id: created.id } })).to.equal(null);
  });

  it("removes an item and adds it back on Undo", async () => {
    const risk = await prisma.caseRisk.create({ data: { caseId, title: "Limitation period", severity: "DEADLINE", description: "Runs in March" } });
    const messageId = await replyWith({
      version: 1,
      target: "risk",
      pane: "command",
      kind: "risk",
      action: "removed",
      itemId: risk.id,
      label: "Limitation period",
      changes: [],
    });
    const audited: Parameters<typeof SecurityAuditSvc.record>[0][] = [];
    const record = SecurityAuditSvc.record;
    SecurityAuditSvc.record = async (input) => void audited.push(input);
    try {
      await card(messageId, "apply").expect(200);
    } finally {
      SecurityAuditSvc.record = record;
    }
    expect(await prisma.caseRisk.findUnique({ where: { id: risk.id } })).to.equal(null);
    // Recorded like a DELETE under /my-cases, though it didn't go through that route.
    const deletion = audited.find((a) => a.action === "case.item_deleted");
    expect(deletion).to.deep.include({ targetType: "case_item", targetId: risk.id, caseId });
    expect(deletion?.payload).to.deep.include({ kind: "risk", messageId });
    const undone = await card(messageId, "undo").expect(200);
    const back = await prisma.caseRisk.findUniqueOrThrow({ where: { id: undone.body.appliedItemId } });
    expect(back).to.include({ caseId, title: "Limitation period", severity: "DEADLINE", description: "Runs in March" });
  });

  it("only the case's own chat applies its edits, and only for someone who may write to it", async () => {
    const w = await prisma.witness.create({ data: { caseId, name: "L. Cruz" } });
    const onPrivate = await replyWith(witnessEdit(w.id, [{ field: "status", from: "OUTSTANDING", to: "READY" }], "L. Cruz"), privateConsultationId);
    await card(onPrivate, "apply", lawyerId, privateConsultationId).expect(404);
    const onCase = await replyWith(witnessEdit(w.id, [{ field: "status", from: "OUTSTANDING", to: "READY" }], "L. Cruz"));
    // The reply is in the case chat, not this one.
    await card(onCase, "apply", lawyerId, privateConsultationId).expect(404);
    // Someone not on the case can't reach the consultation at all.
    const stranger = await card(onCase, "apply", otherId);
    expect(stranger.status).to.be.oneOf([403, 404]);
    expect((await prisma.witness.findUniqueOrThrow({ where: { id: w.id } })).status).to.equal("OUTSTANDING");
  });
});
