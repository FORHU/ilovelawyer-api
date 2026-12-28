/**
 * A document that fails to be read still changes what a client case's overview is built from (its
 * fingerprint counts every file's state), so it must lead to the overview's automatic re-read, as a
 * READY one does. Without it the overview stayed "Your latest message isn't included yet" for good
 * (ilovelawyer-client#443). The failure takes the READY file's road (scheduleCasePostExtraction):
 * the quiet period and the wait for the case's other files, so a bulk upload with an early failure
 * reads the case once, at the end, not once per file. Monkeypatched like
 * document-extraction-socket.spec.ts and case-post-extraction.spec.ts: no DB, S3, SQS or sockets.
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";

import * as sqs from "../src/lib/sqs";
import * as socketLib from "../src/lib/socket";
import * as s3 from "../src/utils/s3";
import * as textExtraction from "../src/utils/document-text-extraction";
import * as chatWonder from "../src/utils/chatWonder";
import DocumentRepo from "../src/repositories/document.repository";
import CaseRepo from "../src/repositories/case.repository";
import ConsentSvc from "../src/services/consent.service";
import ClientIntakeSvc from "../src/services/client-intake.service";
import ClientOverviewSvc from "../src/services/client-overview.service";
import ClientEvidenceSvc from "../src/services/client-evidence.service";
import DocumentExtractionSvc from "../src/services/document-extraction.service";
import { runCasePostExtraction } from "../src/queues/case-post-extraction";

const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve)); };

describe("DocumentExtractionSvc: client overview re-read after a failed document (client#443)", () => {
  const originals = {
    sendMessage: (sqs as any).sendMessage,
    emitToUser: socketLib.emitToUser,
    findByIdWithFile: DocumentRepo.findByIdWithFile,
    updateRagStatus: DocumentRepo.updateRagStatus,
    countPending: DocumentRepo.countPendingExtractionByCase,
    listAllByCase: DocumentRepo.listAllByCase,
    downloadObjectToTempFile: (s3 as any).downloadObjectToTempFile,
    extractPagesFromFile: (textExtraction as any).extractPagesFromFile,
    categorizeDocument: (chatWonder as any).categorizeDocument,
    describeImage: (chatWonder as any).describeImage,
    mayRunAi: ConsentSvc.mayRunAi,
    exists: CaseRepo.exists,
    isClientWorkspaceCase: CaseRepo.isClientWorkspaceCase,
    getFingerprint: CaseRepo.getReadySetFingerprint,
    setFingerprint: CaseRepo.setReadySetFingerprint,
    scheduleAuto: ClientIntakeSvc.scheduleAuto,
    beginAuto: ClientOverviewSvc.beginAuto,
    draftNotes: ClientEvidenceSvc.draftNotes,
  };

  let caseId: string | null;
  let clientCase: boolean;
  let pending: number;
  let sent: { kind: string; caseId: string; userId: string; delaySeconds?: number }[];
  let intakeRuns: string[];

  beforeEach(() => {
    caseId = "case1";
    clientCase = true;
    pending = 0;
    sent = [];
    intakeRuns = [];
    (sqs as any).sendMessage = async (_url: string, body: string, delaySeconds?: number) => {
      sent.push({ ...JSON.parse(body), delaySeconds });
    };
    (socketLib as any).emitToUser = () => {};
    (ConsentSvc as any).mayRunAi = async () => true;
    DocumentRepo.findByIdWithFile = (async () => ({
      id: "doc1", userId: "user1", caseId, consultationId: null, name: "receipt.pdf", mimeType: "application/pdf",
      fileSize: 10, category: null, ragStatus: "PENDING", file: { s3Key: "k/receipt.pdf" },
    })) as any;
    DocumentRepo.updateRagStatus = (async (id: string, ragStatus: string) => ({ id, userId: "user1", caseId, consultationId: null, ragStatus })) as any;
    (DocumentRepo as any).countPendingExtractionByCase = async () => pending;
    (DocumentRepo as any).listAllByCase = async () => [{ id: "doc1", ragStatus: "FAILED" }, { id: "doc2", ragStatus: pending ? "PENDING" : "READY" }];
    (s3 as any).downloadObjectToTempFile = async () => ({ path: "/tmp/doc1", bytes: 10, cleanup: async () => {} });
    (textExtraction as any).extractPagesFromFile = async () => { throw new Error("boom"); };
    (chatWonder as any).categorizeDocument = async () => "Receipt";
    (chatWonder as any).describeImage = async () => null;
    (CaseRepo as any).exists = async () => true;
    (CaseRepo as any).isClientWorkspaceCase = async () => clientCase;
    (CaseRepo as any).getReadySetFingerprint = async () => null;
    (CaseRepo as any).setReadySetFingerprint = async () => {};
    (ClientOverviewSvc as any).beginAuto = async () => false;
    (ClientEvidenceSvc as any).draftNotes = async () => 0;
    (ClientIntakeSvc as any).scheduleAuto = async (_c: string, _u: string, reason: string) => {
      intakeRuns.push(reason);
      return true;
    };
  });

  afterEach(() => {
    (sqs as any).sendMessage = originals.sendMessage;
    (socketLib as any).emitToUser = originals.emitToUser;
    DocumentRepo.findByIdWithFile = originals.findByIdWithFile;
    DocumentRepo.updateRagStatus = originals.updateRagStatus;
    (DocumentRepo as any).countPendingExtractionByCase = originals.countPending;
    (DocumentRepo as any).listAllByCase = originals.listAllByCase;
    (s3 as any).downloadObjectToTempFile = originals.downloadObjectToTempFile;
    (textExtraction as any).extractPagesFromFile = originals.extractPagesFromFile;
    (chatWonder as any).categorizeDocument = originals.categorizeDocument;
    (chatWonder as any).describeImage = originals.describeImage;
    (ConsentSvc as any).mayRunAi = originals.mayRunAi;
    (CaseRepo as any).exists = originals.exists;
    (CaseRepo as any).isClientWorkspaceCase = originals.isClientWorkspaceCase;
    (CaseRepo as any).getReadySetFingerprint = originals.getFingerprint;
    (CaseRepo as any).setReadySetFingerprint = originals.setFingerprint;
    (ClientIntakeSvc as any).scheduleAuto = originals.scheduleAuto;
    (ClientOverviewSvc as any).beginAuto = originals.beginAuto;
    (ClientEvidenceSvc as any).draftNotes = originals.draftNotes;
  });

  it("queues the case's post-extraction run after the quiet period, not an intake run straight away", async () => {
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(sent).to.deep.equal([{ kind: "casePostExtraction", caseId: "case1", userId: "user1", delaySeconds: 20 }]);
    expect(intakeRuns).to.deep.equal([]);
  });

  it("starts no intake run while another file on the case is still being read, then one when it's done", async () => {
    pending = 1;
    await DocumentExtractionSvc.process("doc1");
    await settle();
    sent = [];

    await runCasePostExtraction("case1", "user1");
    expect(intakeRuns).to.deep.equal([]);
    expect(sent).to.have.length(1); // waits again for the file still being read

    pending = 0;
    await runCasePostExtraction("case1", "user1");
    expect(intakeRuns).to.deep.equal(["document"]);
  });

  it("leaves a lawyer's case alone", async () => {
    clientCase = false;
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(sent).to.deep.equal([]);
  });

  it("does nothing for a document on no case", async () => {
    caseId = null;
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(sent).to.deep.equal([]);
  });

  it("queues nothing on a 429, which leaves the document PENDING for a retry", async () => {
    (textExtraction as any).extractPagesFromFile = async () => { throw Object.assign(new Error("rate"), { status: 429 }); };
    await DocumentExtractionSvc.process("doc1");
    await settle();

    expect(sent).to.deep.equal([]);
  });
});
