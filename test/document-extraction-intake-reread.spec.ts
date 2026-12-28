/**
 * A document that fails to be read still changes what a client case's overview is built from (its
 * fingerprint counts every file's state), so it must start the overview's automatic re-read, as a
 * READY one does through runCasePostExtraction. Without it the overview stayed "Your latest message
 * isn't included yet" for good (ilovelawyer-client#443). Monkeypatched like
 * document-extraction-socket.spec.ts: no DB, S3 or sockets.
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";

import * as socketLib from "../src/lib/socket";
import * as s3 from "../src/utils/s3";
import * as textExtraction from "../src/utils/document-text-extraction";
import * as chatWonder from "../src/utils/chatWonder";
import DocumentRepo from "../src/repositories/document.repository";
import CaseRepo from "../src/repositories/case.repository";
import ConsentSvc from "../src/services/consent.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import DocumentExtractionSvc from "../src/services/document-extraction.service";

const settle = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };

describe("DocumentExtractionSvc: client overview re-read after a failed document (client#443)", () => {
  const originals = {
    emitToUser: socketLib.emitToUser,
    findByIdWithFile: DocumentRepo.findByIdWithFile,
    updateRagStatus: DocumentRepo.updateRagStatus,
    downloadObjectToTempFile: (s3 as any).downloadObjectToTempFile,
    extractPagesFromFile: (textExtraction as any).extractPagesFromFile,
    categorizeDocument: (chatWonder as any).categorizeDocument,
    describeImage: (chatWonder as any).describeImage,
    mayRunAi: ConsentSvc.mayRunAi,
    isClientWorkspaceCase: CaseRepo.isClientWorkspaceCase,
    scheduleAuto: ClientIntakeSvc.scheduleAuto,
  };

  let caseId: string | null;
  let clientCase: boolean;
  let scheduled: { caseId: string; userId: string; reason: string }[];

  beforeEach(() => {
    caseId = "case1";
    clientCase = true;
    scheduled = [];
    (socketLib as any).emitToUser = () => {};
    (ConsentSvc as any).mayRunAi = async () => true;
    DocumentRepo.findByIdWithFile = (async () => ({
      id: "doc1", userId: "user1", caseId, consultationId: null, name: "receipt.pdf", mimeType: "application/pdf",
      fileSize: 10, category: null, ragStatus: "PENDING", file: { s3Key: "k/receipt.pdf" },
    })) as any;
    DocumentRepo.updateRagStatus = (async (id: string, ragStatus: string) => ({ id, userId: "user1", caseId, consultationId: null, ragStatus })) as any;
    (s3 as any).downloadObjectToTempFile = async () => ({ path: "/tmp/doc1", bytes: 10, cleanup: async () => {} });
    (chatWonder as any).categorizeDocument = async () => "Receipt";
    (chatWonder as any).describeImage = async () => null;
    (CaseRepo as any).isClientWorkspaceCase = async () => clientCase;
    (ClientIntakeSvc as any).scheduleAuto = async (id: string, userId: string, reason: string) => {
      scheduled.push({ caseId: id, userId, reason });
      return true;
    };
  });

  afterEach(() => {
    (socketLib as any).emitToUser = originals.emitToUser;
    DocumentRepo.findByIdWithFile = originals.findByIdWithFile;
    DocumentRepo.updateRagStatus = originals.updateRagStatus;
    (s3 as any).downloadObjectToTempFile = originals.downloadObjectToTempFile;
    (textExtraction as any).extractPagesFromFile = originals.extractPagesFromFile;
    (chatWonder as any).categorizeDocument = originals.categorizeDocument;
    (chatWonder as any).describeImage = originals.describeImage;
    (ConsentSvc as any).mayRunAi = originals.mayRunAi;
    (CaseRepo as any).isClientWorkspaceCase = originals.isClientWorkspaceCase;
    (ClientIntakeSvc as any).scheduleAuto = originals.scheduleAuto;
  });

  it("starts the client overview's re-read when a client case's document fails", async () => {
    (textExtraction as any).extractPagesFromFile = async () => { throw new Error("boom"); };
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(scheduled).to.deep.equal([{ caseId: "case1", userId: "user1", reason: "document" }]);
  });

  it("leaves a lawyer's case alone", async () => {
    clientCase = false;
    (textExtraction as any).extractPagesFromFile = async () => { throw new Error("boom"); };
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(scheduled).to.deep.equal([]);
  });

  it("does nothing for a document on no case", async () => {
    caseId = null;
    (textExtraction as any).extractPagesFromFile = async () => { throw new Error("boom"); };
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(scheduled).to.deep.equal([]);
  });

  it("doesn't start it on a 429, which leaves the document PENDING for a retry", async () => {
    (textExtraction as any).extractPagesFromFile = async () => { throw Object.assign(new Error("rate"), { status: 429 }); };
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(scheduled).to.deep.equal([]);
  });
});
