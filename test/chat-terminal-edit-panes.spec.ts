/** Apply and Undo of chat-proposed edits on the panes past the first six, through the real routes
 * and pane services against local Postgres: an edit sends the fields its pane always takes, an item
 * that belongs to another is added to it, Undo puts back what the pane's own write changed besides
 * the edit, a removed theory comes back with its claims, and the mind map steps back a version. */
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
import { terminalEditAdapter } from "../src/services/terminal-edit-adapters";
import type { ProposedEdit } from "../src/types/proposed-edit";

describe("Chat-proposed Terminal edits on the other panes (local Postgres)", () => {
  const app = express().use(express.json()).use("/api/chat", chatRouter).use(errorHandler);
  let lawyerId: string;
  let caseId: string;
  let consultationId: string;
  const auth = () => `Bearer ${jwt.sign({ userId: lawyerId }, ACCESS_TOKEN_SECRET)}`;
  const card = (messageId: string, action: "apply" | "undo") =>
    request(app)
      .post(`/api/chat/consultations/${consultationId}/messages/${messageId}/proposed-edit/${action}`)
      .set("Authorization", auth())
      .set("X-Organization-Id", `user:${lawyerId}`);

  async function replyWith(proposal: Omit<ProposedEdit, "version" | "pane" | "kind">) {
    const adapter = terminalEditAdapter(proposal.target)!;
    const ask = await ChatRepo.createMessage(consultationId, "user", "please change it", lawyerId);
    const reply = await ChatRepo.createMessage(consultationId, "assistant", "A card below offers the change.", undefined, ask.id);
    await ChatTerminalEditSvc.save(reply.id, caseId, { version: 1, pane: adapter.pane, kind: adapter.kind, ...proposal });
    return reply.id;
  }

  before(async () => {
    const tenant = await prisma.tenant.upsert({ where: { code: "PH" }, update: {}, create: { code: "PH", name: "Philippines" } });
    const handle = `chat-panes-${randomUUID()}`;
    lawyerId = (await prisma.user.create({ data: { email: `${handle}@example.test`, username: handle, role: "LAWYER", tenantId: tenant.id } })).id;
    caseId = (await prisma.case.create({ data: { userId: lawyerId, caseName: "Reyes v. Acme Corp." } })).id;
    consultationId = (await prisma.consultation.create({ data: { userId: lawyerId, caseId, title: "Panes" } })).id;
  });

  after(async () => {
    await prisma.case.deleteMany({ where: { id: caseId } });
    await prisma.consultation.deleteMany({ where: { id: consultationId } });
    await prisma.user.deleteMany({ where: { id: lawyerId } });
  });

  it("notes a contradiction's resolution with the status its pane always sends, and undoes it", async () => {
    const doc = await prisma.document.create({ data: { caseId, userId: lawyerId, name: "Payslip" } });
    const x = await prisma.evidenceContradiction.create({
      data: { caseId, kind: "DATE", leftDocumentId: doc.id, rightDocumentId: doc.id, leftExcerpt: "March", rightExcerpt: "April", factKey: "start date", leftValue: "March", rightValue: "April" },
    });
    const messageId = await replyWith({
      target: "contradiction",
      action: "edited",
      itemId: x.id,
      label: "start date: March vs April",
      changes: [{ field: "status", from: "OPEN", to: "RESOLVED" }, { field: "resolutionNote", from: null, to: "Payslips settle it" }],
    });
    await card(messageId, "apply").expect(200);
    expect(await prisma.evidenceContradiction.findUniqueOrThrow({ where: { id: x.id } })).to.include({ status: "RESOLVED", resolutionNote: "Payslips settle it", resolvedById: lawyerId });
    await card(messageId, "undo").expect(200);
    // Who resolved it, and when, go back with the status: the pane's write set them, not the edit.
    expect(await prisma.evidenceContradiction.findUniqueOrThrow({ where: { id: x.id } })).to.include({ status: "OPEN", resolutionNote: null, resolvedById: null, resolvedAt: null });
  });

  it("puts back what a pane's own write cleared: a damages amount's basis and note", async () => {
    const d = await prisma.damageClaim.create({ data: { caseId, title: "Back pay", amount: 30000, amountBasis: "CALCULATED", amountNote: "3 months × 10,000" } });
    const messageId = await replyWith({ target: "damage", action: "edited", itemId: d.id, label: "Back pay", changes: [{ field: "amount", from: 30000, to: 36000 }] });
    const applied = await card(messageId, "apply").expect(200);
    expect(await prisma.damageClaim.findUniqueOrThrow({ where: { id: d.id } })).to.include({ amount: 36000, amountBasis: null, amountNote: null });
    expect(applied.body.sideEffects).to.deep.include.members([{ field: "amountBasis", before: "CALCULATED", after: null }]);
    await card(messageId, "undo").expect(200);
    expect(await prisma.damageClaim.findUniqueOrThrow({ where: { id: d.id } })).to.include({ amount: 30000, amountBasis: "CALCULATED", amountNote: "3 months × 10,000" });
  });

  it("adds a claim to the theory it names, and removes it on Undo", async () => {
    const theory = await prisma.caseTheory.create({ data: { caseId, authorUserId: lawyerId, title: "Constructive dismissal", thesis: "Pay was cut" } });
    const messageId = await replyWith({
      target: "theoryClaim",
      action: "added",
      itemId: null,
      label: "No warning was given",
      parentId: theory.id,
      parentLabel: "Constructive dismissal",
      changes: [{ field: "statement", from: null, to: "No warning was given" }, { field: "stance", from: null, to: "ASSERTS" }],
    });
    const applied = await card(messageId, "apply").expect(200);
    const claim = await prisma.theoryClaim.findUniqueOrThrow({ where: { id: applied.body.appliedItemId } });
    expect(claim).to.include({ theoryId: theory.id, statement: "No warning was given", stance: "ASSERTS" });
    expect(await prisma.caseManualEdit.findFirst({ where: { caseId, itemId: claim.id, action: "added" } })).to.include({ pane: "theories", sourceMessageId: messageId });
    await card(messageId, "undo").expect(200);
    expect(await prisma.theoryClaim.findUnique({ where: { id: claim.id } })).to.equal(null);
  });

  it("removes a theory, and Undo brings it back with its claims, assumptions and graph node", async () => {
    const theory = await prisma.caseTheory.create({ data: { caseId, authorUserId: lawyerId, title: "Unfair labour practice", thesis: "Union activity" } });
    const claim = await prisma.theoryClaim.create({ data: { theoryId: theory.id, statement: "He joined the union in May", stance: "ASSERTS" } });
    const assumption = await prisma.theoryAssumption.create({ data: { theoryId: theory.id, statement: "The memo is genuine" } });
    const node = await prisma.caseGraphNode.create({ data: { caseId, nodeType: "THEORY", refId: theory.id } });
    const messageId = await replyWith({ target: "theory", action: "removed", itemId: theory.id, label: "Unfair labour practice", changes: [] });
    await card(messageId, "apply").expect(200);
    expect(await prisma.caseTheory.findUnique({ where: { id: theory.id } })).to.equal(null);
    expect(await prisma.theoryClaim.findUnique({ where: { id: claim.id } })).to.equal(null);
    await card(messageId, "undo").expect(200);
    expect(await prisma.caseTheory.findUniqueOrThrow({ where: { id: theory.id } })).to.include({ title: "Unfair labour practice", authorUserId: lawyerId });
    expect(await prisma.theoryClaim.findUniqueOrThrow({ where: { id: claim.id } })).to.include({ theoryId: theory.id });
    expect(await prisma.theoryAssumption.findUniqueOrThrow({ where: { id: assumption.id } })).to.include({ statement: "The memo is genuine" });
    expect(await prisma.caseGraphNode.findUniqueOrThrow({ where: { id: node.id } })).to.include({ refId: theory.id });
  });

  it("disputes a decision and reactivates it on Undo", async () => {
    const decision = await prisma.decisionRecord.create({ data: { caseId, anchor: "Dismissal was without just cause", payload: {} } });
    const messageId = await replyWith({
      target: "decision",
      action: "edited",
      itemId: decision.id,
      label: "Dismissal was without just cause",
      changes: [{ field: "status", from: "ACTIVE", to: "DISPUTED" }, { field: "disputeNote", from: null, to: "The memo says otherwise" }],
    });
    await card(messageId, "apply").expect(200);
    expect(await prisma.decisionRecord.findUniqueOrThrow({ where: { id: decision.id } })).to.include({ status: "DISPUTED", disputeNote: "The memo says otherwise" });
    await card(messageId, "undo").expect(200);
    expect(await prisma.decisionRecord.findUniqueOrThrow({ where: { id: decision.id } })).to.include({ status: "ACTIVE", disputeNote: null });
  });

  it("renames a map point, and Undo steps the map back to the version before", async () => {
    await prisma.caseMindMap.create({
      data: {
        caseId,
        data: {
          id: "root",
          label: "Reyes v. Acme Corp.",
          isRoot: true,
          depth: 0,
          children: [{ id: "facts", label: "Facts", depth: 1, children: [{ id: "facts-pay", label: "Pay cut", depth: 2, children: [] }] }],
        },
      },
    });
    const points = await terminalEditAdapter("mapPoint")!.list(caseId);
    const pay = points.find((p) => p.label === "Pay cut")!;
    expect(pay).to.include({ under: "Facts" });
    const messageId = await replyWith({ target: "mapPoint", action: "edited", itemId: pay.id, label: "Pay cut", changes: [{ field: "label", from: "Pay cut", to: "Pay cut in March" }] });
    const applied = await card(messageId, "apply").expect(200);
    expect(applied.body.revision).to.be.a("number");
    const renamed = (await terminalEditAdapter("mapPoint")!.list(caseId)).map((p) => p.label);
    expect(renamed).to.include("Pay cut in March");
    await card(messageId, "undo").expect(200);
    const back = (await terminalEditAdapter("mapPoint")!.list(caseId)).map((p) => p.label);
    expect(back).to.include("Pay cut").and.not.include("Pay cut in March");
    expect(await prisma.caseManualEdit.findFirst({ where: { caseId, kind: "mapPoint", action: "reverted" } })).to.include({ sourceMessageId: messageId });
  });

  it("edits the case's own details and puts them back", async () => {
    const messageId = await replyWith({
      target: "caseDetails",
      action: "edited",
      itemId: caseId,
      label: "Reyes v. Acme Corp.",
      changes: [{ field: "jurisdiction", from: null, to: "NLRC Manila" }],
    });
    await card(messageId, "apply").expect(200);
    expect(await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).to.include({ jurisdiction: "NLRC Manila" });
    expect(await prisma.caseManualEdit.findFirst({ where: { caseId, kind: "caseDetails" } })).to.include({ pane: "command", sourceMessageId: messageId });
    await card(messageId, "undo").expect(200);
    expect((await prisma.case.findUniqueOrThrow({ where: { id: caseId } })).jurisdiction ?? "").to.equal("");
  });
});
