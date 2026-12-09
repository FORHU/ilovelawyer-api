import { expect } from "chai";
import crypto from "crypto";
import { describe, it, before, after } from "mocha";
import type { DocumentFailureReason, RagStatus } from "@prisma/client";
import prisma from "../src/lib/prisma";
import * as config from "../src/config";
import { ownScope } from "../src/utils/workspace";
import CaseCopySvc from "../src/services/case-copy.service";
import CaseSeedSvc from "../src/services/case-seed.service";
import CaseSvc from "../src/services/case.service";
import DocumentExtractionQueue from "../src/queues/document-extraction.queue";
import {
  consultationPreview,
  excludedDocuments,
  freezeDisclosure,
  readDisclosure,
} from "../src/services/consultation-disclosure.service";
import { captureApprovedHandoff } from "../src/markets/kr/approved-handoff-capture";
import { deliverApprovedHandoff } from "../src/markets/kr/approved-handoff";
import type { ClientWorkspace } from "../src/services/client-case.service";
import type HttpError from "../src/utils/http-error";

/** ilovelawyer-client#316: the client is told which files can't be read before sending, and the
 * lawyer's case says how many of the client's files weren't shared into it. */
describe("unreadable files notice (ilovelawyer-client#316)", () => {
  const userIds: string[] = [];
  const originalCopyObject = CaseCopySvc.copyObject;
  const originalEnqueue = DocumentExtractionQueue.enqueueMany;
  let failingKeys = new Set<string>();
  // The frozen disclosure and handoff snapshot are sealed fields.
  const cfg = config as unknown as Record<string, unknown>;
  const savedEncryption = { enabled: cfg.FIELD_ENCRYPTION_ENABLED, key: cfg.FIELD_ENCRYPTION_KEY };

  before(async () => {
    cfg.FIELD_ENCRYPTION_ENABLED = true;
    cfg.FIELD_ENCRYPTION_KEY = crypto.randomBytes(32).toString("base64");
    for (const [code, name] of [["UK", "United Kingdom"], ["PH", "Philippines"], ["KR", "Korea"]])
      await prisma.tenant.upsert({ where: { code }, create: { code, name }, update: {} });
    CaseCopySvc.copyObject = async (from) => {
      if (failingKeys.has(from)) throw Object.assign(new Error("S3 unavailable"), { $metadata: { httpStatusCode: 503 } });
    };
    DocumentExtractionQueue.enqueueMany = () => {};
  });

  after(async () => {
    cfg.FIELD_ENCRYPTION_ENABLED = savedEncryption.enabled;
    cfg.FIELD_ENCRYPTION_KEY = savedEncryption.key;
    CaseCopySvc.copyObject = originalCopyObject;
    DocumentExtractionQueue.enqueueMany = originalEnqueue;
    const cases = await prisma.case.findMany({
      where: { OR: [{ userId: { in: userIds } }, { organization: { createdById: { in: userIds } } }] },
      select: { id: true },
    });
    const caseIds = cases.map((c) => c.id);
    await prisma.approvedHandoff.deleteMany({ where: { caseId: { in: caseIds } } });
    const docs = await prisma.document.findMany({ where: { caseId: { in: caseIds } }, select: { fileId: true } });
    await prisma.document.deleteMany({ where: { caseId: { in: caseIds } } });
    await prisma.file.deleteMany({ where: { id: { in: docs.map((d) => d.fileId!).filter(Boolean) } } });
    await prisma.case.deleteMany({ where: { id: { in: caseIds } } });
    await prisma.organization.deleteMany({ where: { createdById: { in: userIds } } });
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  });

  async function makeUser(tenantCode: string) {
    const id = crypto.randomUUID();
    await prisma.user.create({
      data: { id, email: `unreadable-${id}@example.com`, username: `unreadable-${id}`, tenant: { connect: { code: tenantCode } } },
    });
    userIds.push(id);
    return id;
  }

  /** A client's personal workspace (what clientWorkspaceOf(req) gives) with one case in it. */
  async function clientCase(tenantCode: "UK" | "PH" | "KR") {
    const clientId = await makeUser(tenantCode);
    const org = await prisma.organization.create({
      data: {
        name: `Client ${clientId}`,
        slug: `unreadable-${clientId}`,
        isPersonal: true,
        createdBy: { connect: { id: clientId } },
        tenant: { connect: { code: tenantCode } },
        members: { create: { userId: clientId, role: "OWNER", status: "ACCEPTED" } },
      },
    });
    const workspace: ClientWorkspace = { id: org.id, role: "OWNER", tenantCode };
    const source = await prisma.case.create({ data: { caseName: "Unpaid wages", userId: clientId, organizationId: org.id } });
    const add = async (name: string, ragStatus: RagStatus, failureReason: DocumentFailureReason | null = null, extra: { status?: "ACTIVE" | "ARCHIVED"; noFile?: boolean } = {}) => {
      const file = extra.noFile ? null : await prisma.file.create({ data: { filename: name, s3Key: `documents/cases/${source.id}/${crypto.randomUUID()}-${name}` } });
      const doc = await prisma.document.create({
        data: { userId: clientId, organizationId: org.id, caseId: source.id, name, ragStatus, failureReason, fileId: file?.id, status: extra.status ?? "ACTIVE" },
      });
      return { ...doc, file };
    };
    return { clientId, workspace, source, add };
  }

  /** A case where the client has one of each kind of file. */
  async function mixedCase(tenantCode: "UK" | "PH" | "KR") {
    const c = await clientCase(tenantCode);
    const docs = {
      ready: await c.add("contract.pdf", "READY"),
      corrupted: await c.add("payslip.pdf", "FAILED", "CORRUPTED"),
      unsupported: await c.add("voice.webm", "FAILED", "UNSUPPORTED"),
      failedUnknown: await c.add("scan.tiff", "FAILED"),
      pending: await c.add("letter.docx", "PENDING"),
      archived: await c.add("old.pdf", "FAILED", "CORRUPTED", { status: "ARCHIVED" }),
    };
    return { ...c, docs };
  }

  const byId = <T extends { id: string }>(list: T[]) => [...list].sort((a, b) => a.id.localeCompare(b.id));

  describe("client request flows: excludedDocuments", () => {
    for (const tenantCode of ["UK", "KR"] as const) {
      it(`${tenantCode}: the consultation preview names each unreadable or still-reading file with its reason`, async () => {
        const { workspace, source, docs } = await mixedCase(tenantCode);
        const preview = await consultationPreview(workspace, source.id);

        expect(preview.excludedDocuments).to.deep.equal(
          byId([
            { id: docs.corrupted.id, name: "payslip.pdf", reason: "CORRUPTED" },
            { id: docs.unsupported.id, name: "voice.webm", reason: "UNSUPPORTED" },
            { id: docs.failedUnknown.id, name: "scan.tiff", reason: "PROCESSING_FAILED" },
            { id: docs.pending.id, name: "letter.docx", reason: "PENDING" },
          ]),
        );
        // FAILED files can't be chosen; a file still being read can, and is also listed above.
        expect(preview.documents.map((d) => d.id).sort()).to.deep.equal([docs.ready.id, docs.pending.id].sort());
      });

      it(`${tenantCode}: a file finishing its read doesn't change summaryVersion`, async () => {
        const { workspace, source, docs } = await mixedCase(tenantCode);
        const before = await consultationPreview(workspace, source.id);
        await prisma.document.update({ where: { id: docs.pending.id }, data: { ragStatus: "READY" } });
        const after = await consultationPreview(workspace, source.id);
        expect(after.summaryVersion).to.equal(before.summaryVersion);
        expect(after.excludedDocuments.map((d) => d.id)).to.not.include(docs.pending.id);
      });
    }

    for (const tenantCode of ["UK", "KR"] as const) {
      it(`${tenantCode}: a file whose stored copy is gone is listed as couldn't be processed, and reported to the lawyer's count`, async () => {
        const { workspace, source, add, docs } = await clientCase(tenantCode).then(async (c) => ({ ...c, docs: { ready: await c.add("contract.pdf", "READY") } }));
        const vanished = await add("photo.jpg", "READY");
        await prisma.file.update({ where: { id: vanished.file!.id }, data: { deletedAt: new Date() } });

        const preview = await consultationPreview(workspace, source.id);
        expect(preview.documents.map((d) => d.id)).to.deep.equal([docs.ready.id]);
        expect(preview.excludedDocuments).to.deep.equal([{ id: vanished.id, name: "photo.jpg", reason: "PROCESSING_FAILED" }]);

        const lawyerId = await makeUser(tenantCode);
        const frozen = await prisma.$transaction((tx) =>
          freezeDisclosure(tx, workspace, source.id, lawyerId, { summaryVersion: preview.summaryVersion, sharedDocumentIds: [docs.ready.id], shareConversation: false }, [], preview),
        );
        expect(readDisclosure(frozen.stored).unreadableDocumentIds).to.deep.equal([vanished.id]);
      });
    }

    it("PH: the request form's endpoint lists the same files, though PH has no consultation preview", async () => {
      const { workspace, source, docs } = await mixedCase("PH");
      const failure = await consultationPreview(workspace, source.id).catch((e: HttpError) => e);
      expect((failure as HttpError).statusCode).to.equal(404);

      const { excludedDocuments: list } = await excludedDocuments(workspace, source.id);
      expect(list).to.deep.equal(
        byId([
          { id: docs.corrupted.id, name: "payslip.pdf", reason: "CORRUPTED" },
          { id: docs.unsupported.id, name: "voice.webm", reason: "UNSUPPORTED" },
          { id: docs.failedUnknown.id, name: "scan.tiff", reason: "PROCESSING_FAILED" },
          { id: docs.pending.id, name: "letter.docx", reason: "PENDING" },
        ]),
      );
    });

    for (const tenantCode of ["UK", "PH", "KR"] as const) {
      it(`${tenantCode}: readable files and archived files are never listed, and another client's case is not found`, async () => {
        const { workspace, source, docs } = await mixedCase(tenantCode);
        const ids = (await excludedDocuments(workspace, source.id)).excludedDocuments.map((d) => d.id);
        expect(ids).to.not.include(docs.ready.id);
        expect(ids).to.not.include(docs.archived.id);

        const other = await clientCase(tenantCode);
        const failure = await excludedDocuments(other.workspace, source.id).catch((e: HttpError) => e);
        expect((failure as HttpError).statusCode).to.equal(404);
      });
    }
  });

  describe("lawyer side: unsharedClientDocumentCount on GET /api/my-cases/:id", () => {
    it("PH: seeding counts unreadable, missing and failed-to-copy files, not readable or still-reading ones", async () => {
      const { source, add, docs } = await mixedCase("PH");
      await add("gone.pdf", "READY", null, { noFile: true });
      const flaky = await add("photo.jpg", "READY");
      failingKeys = new Set([flaky.file!.s3Key!]);
      const lawyerId = await makeUser("PH");
      try {
        const { caseId } = await CaseSeedSvc.seed({ sourceCaseId: source.id, lawyerId, organizationId: null });
        const shared = await prisma.document.findMany({ where: { caseId }, select: { name: true } });
        expect(shared.map((d) => d.name).sort()).to.deep.equal(["contract.pdf", "letter.docx"]);

        const lawyerCase = await CaseSvc.getDetail(caseId, ownScope(lawyerId), lawyerId);
        // payslip, voice, scan (FAILED) + gone (no object) + photo (copy failed). The archived file
        // was never the client's to share.
        expect(lawyerCase.unsharedClientDocumentCount).to.equal(5);
        expect(docs.archived.status).to.equal("ARCHIVED");
      } finally {
        failingKeys = new Set();
      }
    });

    it("a lawyer's own case not built from a client's has no count", async () => {
      const lawyerId = await makeUser("UK");
      const own = await prisma.case.create({ data: { caseName: "My own matter", userId: lawyerId } });
      const result = await CaseSvc.getDetail(own.id, ownScope(lawyerId), lawyerId);
      expect(result.unsharedClientDocumentCount).to.equal(null);
    });

    for (const tenantCode of ["UK", "KR"] as const) {
      it(`${tenantCode}: a selective request counts the files the client was told can't be read plus failed copies, never an unselected file`, async () => {
        const { workspace, source, add, docs } = await mixedCase(tenantCode);
        const unselected = await add("diary.pdf", "READY");
        const flaky = await add("receipt.png", "READY");
        const lawyerId = await makeUser(tenantCode);

        const preview = await consultationPreview(workspace, source.id);
        const selection = [docs.ready.id, docs.pending.id, flaky.id];
        const frozen = await prisma.$transaction((tx) =>
          freezeDisclosure(tx, workspace, source.id, lawyerId, { summaryVersion: preview.summaryVersion, sharedDocumentIds: selection, shareConversation: false }, [], preview),
        );
        const disclosure = readDisclosure(frozen.stored);
        expect(disclosure.unreadableDocumentIds?.sort()).to.deep.equal([docs.corrupted.id, docs.unsupported.id, docs.failedUnknown.id].sort());

        // EngagementStartSvc.captureSelectedCase / approveConsultation, then delivery.
        const owned = await prisma.case.create({ data: { caseName: "Consultation request", userId: lawyerId, copiedFromCaseId: source.id, copiedAt: new Date() } });
        await prisma.$transaction((tx) =>
          captureApprovedHandoff(tx, source, owned.id, new Date(), disclosure.documentIds, undefined, disclosure.unreadableDocumentIds),
        );
        failingKeys = new Set([flaky.file!.s3Key!]);
        try {
          await deliverApprovedHandoff(owned.id);
        } finally {
          failingKeys = new Set();
        }

        const shared = await prisma.document.findMany({ where: { caseId: owned.id }, select: { name: true } });
        expect(shared.map((d) => d.name).sort()).to.deep.equal(["contract.pdf", "letter.docx"]);
        const lawyerCase = await CaseSvc.getDetail(owned.id, ownScope(lawyerId), lawyerId);
        // 3 unreadable at send + receipt.png's failed copy; diary.pdf was the client's choice.
        expect(lawyerCase.unsharedClientDocumentCount).to.equal(4);
        expect(unselected.id).to.not.be.oneOf(selection);

        // A retried copy that succeeds is shared after all, and drops out of the count.
        await deliverApprovedHandoff(owned.id);
        expect((await CaseSvc.getDetail(owned.id, ownScope(lawyerId), lawyerId)).unsharedClientDocumentCount).to.equal(3);
      });
    }

    it("a handoff case built before the count existed shows no count rather than a partial one", async () => {
      const { source, add } = await clientCase("KR");
      const flaky = await add("receipt.png", "READY");
      const lawyerId = await makeUser("KR");
      const owned = await prisma.case.create({ data: { caseName: "상담 요청", userId: lawyerId, copiedFromCaseId: source.id, copiedAt: new Date() } });
      await prisma.$transaction((tx) => captureApprovedHandoff(tx, source, owned.id, new Date()));
      await prisma.case.update({ where: { id: owned.id }, data: { unsharedClientDocumentCount: null } });
      failingKeys = new Set([flaky.file!.s3Key!]);
      try {
        await deliverApprovedHandoff(owned.id);
      } finally {
        failingKeys = new Set();
      }
      expect((await CaseSvc.getDetail(owned.id, ownScope(lawyerId), lawyerId)).unsharedClientDocumentCount).to.equal(null);
    });

    it("KR: a full approval (no selection) counts every unreadable file it left behind", async () => {
      const { source, docs } = await mixedCase("KR");
      const lawyerId = await makeUser("KR");
      const owned = await prisma.case.create({ data: { caseName: "상담 요청", userId: lawyerId, copiedFromCaseId: source.id, copiedAt: new Date() } });
      await prisma.$transaction((tx) => captureApprovedHandoff(tx, source, owned.id, new Date()));
      await deliverApprovedHandoff(owned.id);

      const shared = await prisma.document.findMany({ where: { caseId: owned.id }, select: { name: true } });
      expect(shared.map((d) => d.name).sort()).to.deep.equal(["contract.pdf", "letter.docx"]);
      const lawyerCase = await CaseSvc.getDetail(owned.id, ownScope(lawyerId), lawyerId);
      expect(lawyerCase.unsharedClientDocumentCount).to.equal(3);
      expect(docs.archived.status).to.equal("ARCHIVED");
    });
  });
});
