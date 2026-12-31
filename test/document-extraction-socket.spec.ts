/**
 * DocumentExtractionSvc pushes live status over the existing socket.io notification channel
 * (lib/socket.ts's emitToUser) — document:started / document:ready / document:failed /
 * document:retrying — the same best-effort pattern as chat:* events. Document.ragStatus in the DB
 * stays the source of truth; a failed or skipped emit must never change a job's outcome.
 *
 * No AWS/DB/real sockets: repositories, S3, extraction, embedding and emitToUser are
 * monkeypatched on the CommonJS module objects (same pattern as chat-generation-queue.spec.ts).
 */
import { expect } from "chai";
import { describe, it, beforeEach, afterEach } from "mocha";
import { Prisma } from "@prisma/client";

import * as socketLib from "../src/lib/socket";
import * as s3 from "../src/utils/s3";
import * as textExtraction from "../src/utils/document-text-extraction";
import * as embedding from "../src/utils/embedding";
import * as chatWonder from "../src/utils/chatWonder";
import prisma from "../src/lib/prisma";
import DocumentRepo from "../src/repositories/document.repository";
import DocumentChunkRepo from "../src/repositories/document-chunk.repository";
import ConsentSvc from "../src/services/consent.service";
import DocumentExtractionSvc, { EMBED_ROUND_CHUNKS, failureReasonOf, imageWithoutTextPlaceholder } from "../src/services/document-extraction.service";
import * as transcription from "../src/services/transcription.service";
import { TRANSCRIBE_JOB_FAILED } from "../src/services/transcription.service";

interface Emitted {
  userId: string;
  event: string;
  payload: any;
}

const baseDoc = {
  id: "doc1",
  userId: "user1",
  caseId: null as string | null,
  consultationId: "consult1" as string | null,
  name: "contract.pdf",
  mimeType: "application/pdf",
  fileSize: 1234,
  category: null as string | null,
  ragStatus: "PENDING",
  file: { s3Key: "k/contract.pdf" },
};

describe("DocumentExtractionSvc socket events", () => {
  const originals = {
    emitToUser: socketLib.emitToUser,
    findByIdWithFile: DocumentRepo.findByIdWithFile,
    updateRagStatus: DocumentRepo.updateRagStatus,
    updateExtractionMeta: DocumentRepo.updateExtractionMeta,
    updateCategory: DocumentRepo.updateCategory,
    downloadObjectToTempFile: (s3 as any).downloadObjectToTempFile,
    extractPagesFromFile: (textExtraction as any).extractPagesFromFile,
    embedTexts: (embedding as any).embedTexts,
    categorizeDocument: (chatWonder as any).categorizeDocument,
    describeImage: (chatWonder as any).describeImage,
    transaction: (prisma as any).$transaction,
    deleteByDocument: DocumentChunkRepo.deleteByDocument,
    insertMany: DocumentChunkRepo.insertMany,
    verify: DocumentChunkRepo.verify,
    mayRunAi: ConsentSvc.mayRunAi,
  };

  let emitted: Emitted[];
  let statusWrites: string[];
  let failureReasons: (string | undefined)[];
  let doc: typeof baseDoc | null;
  let pages: { pageNumber: number; text: string }[];
  let insertedCount: number;
  let cleanups: number;
  let storageCalls: string[];
  let insertedIndexes: number[];
  let aiAllowed: boolean;
  const downloadedBytes = 5678;

  beforeEach(() => {
    emitted = [];
    statusWrites = [];
    failureReasons = [];
    aiAllowed = true;
    (ConsentSvc as any).mayRunAi = async () => aiAllowed;
    doc = { ...baseDoc };
    pages = [{ pageNumber: 1, text: "This agreement is entered into by the parties." }];
    insertedCount = 0;

    (socketLib as any).emitToUser = (userId: string, event: string, payload: any) => {
      emitted.push({ userId, event, payload });
    };
    DocumentRepo.findByIdWithFile = (async () => doc) as any;
    DocumentRepo.updateRagStatus = (async (id: string, ragStatus: string, failureReason?: string) => {
      statusWrites.push(ragStatus);
      failureReasons.push(failureReason);
      return { ...baseDoc, id, ragStatus };
    }) as any;
    DocumentRepo.updateExtractionMeta = (async () => ({})) as any;
    DocumentRepo.updateCategory = async (_id, category) => category;
    cleanups = 0;
    (s3 as any).downloadObjectToTempFile = async () => ({
      path: "/tmp/doc1",
      bytes: downloadedBytes,
      cleanup: async () => {
        cleanups += 1;
      },
    });
    (textExtraction as any).extractPagesFromFile = async () => ({ pages, method: "text", ocrAttempted: false });
    (embedding as any).embedTexts = async (texts: string[]) => texts.map(() => [0.1, 0.2]);
    (chatWonder as any).categorizeDocument = async () => "Contract";
    (chatWonder as any).describeImage = async () => null;
    storageCalls = [];
    insertedIndexes = [];
    (prisma as any).$transaction = async (fn: (tx: unknown) => Promise<unknown>) => {
      storageCalls.push("transaction");
      return fn({});
    };
    DocumentChunkRepo.deleteByDocument = (async () => {
      storageCalls.push("delete");
      insertedCount = 0;
    }) as any;
    DocumentChunkRepo.insertMany = (async (rows: { chunkIndex: number }[]) => {
      storageCalls.push(`insert:${rows.length}`);
      insertedCount += rows.length;
      insertedIndexes.push(...rows.map((r) => r.chunkIndex));
    }) as any;
    DocumentChunkRepo.verify = (async () => ({ chunkCount: insertedCount, embeddedCount: insertedCount })) as any;
  });

  afterEach(() => {
    (socketLib as any).emitToUser = originals.emitToUser;
    DocumentRepo.findByIdWithFile = originals.findByIdWithFile;
    DocumentRepo.updateRagStatus = originals.updateRagStatus;
    DocumentRepo.updateExtractionMeta = originals.updateExtractionMeta;
    DocumentRepo.updateCategory = originals.updateCategory;
    (s3 as any).downloadObjectToTempFile = originals.downloadObjectToTempFile;
    (textExtraction as any).extractPagesFromFile = originals.extractPagesFromFile;
    (embedding as any).embedTexts = originals.embedTexts;
    (chatWonder as any).categorizeDocument = originals.categorizeDocument;
    (chatWonder as any).describeImage = originals.describeImage;
    (prisma as any).$transaction = originals.transaction;
    DocumentChunkRepo.deleteByDocument = originals.deleteByDocument;
    DocumentChunkRepo.insertMany = originals.insertMany;
    DocumentChunkRepo.verify = originals.verify;
    (ConsentSvc as any).mayRunAi = originals.mayRunAi;
  });

  it("holds the document back, sending nothing to the AI, while its owner hasn't consented (#699)", async () => {
    aiAllowed = false;
    let downloaded = false;
    let embedded = false;
    (s3 as any).downloadObjectToTempFile = async () => {
      downloaded = true;
      throw new Error("should not download");
    };
    (embedding as any).embedTexts = async () => {
      embedded = true;
      return [];
    };
    await DocumentExtractionSvc.process("doc1");

    expect(downloaded).to.equal(false);
    expect(embedded).to.equal(false);
    expect(emitted).to.deep.equal([]);
    expect(statusWrites).to.not.include("READY");
    expect(statusWrites).to.not.include("FAILED");
  });

  it("emits document:started then document:ready (with pageCount and category) to the uploader on success", async () => {
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:ready"]);
    expect(emitted.every((e) => e.userId === "user1")).to.equal(true);
    expect(emitted[0].payload).to.include({ documentId: "doc1", consultationId: "consult1", ragStatus: "PENDING" });
    expect(emitted[1].payload).to.include({ documentId: "doc1", ragStatus: "READY", pageCount: 1, category: "Contract" });
    expect(statusWrites).to.include("READY");
  });

  it("keeps a client-supplied category instead of the AI's, and reports it on document:ready", async () => {
    doc = { ...baseDoc, category: "Evidence" };
    await DocumentExtractionSvc.process("doc1");

    expect(emitted[1].event).to.equal("document:ready");
    expect(emitted[1].payload.category).to.equal("Evidence");
  });

  it("files a recording under Recordings without asking the AI, in the site's languages (#919)", async () => {
    const original = transcription.transcribeS3Media;
    const languages: unknown[] = [];
    let asked = false;
    (transcription as any).transcribeS3Media = async (_key: string, _label: string, options: { languageOptions?: string[] }) => {
      languages.push(options.languageOptions);
      return "My certified demand letter tells my landlord I will not renew.";
    };
    (chatWonder as any).categorizeDocument = async () => { asked = true; return "Demand Letter"; };
    try {
      const memo = { ...baseDoc, name: "story.mp3", mimeType: "audio/mpeg" };
      doc = { ...memo, organization: { tenant: { code: "KR" } } } as any;
      await DocumentExtractionSvc.process("doc1");
      expect(emitted.at(-1)!.payload.category).to.equal("Recordings");
      doc = { ...memo, category: "My folder", organization: { tenant: { code: "UK" } } } as any;
      await DocumentExtractionSvc.process("doc1");
      expect(emitted.at(-1)!.payload.category).to.equal("My folder");
      expect(languages).to.deep.equal([["ko-KR", "en-US"], ["en-GB"]]);
      expect(asked).to.equal(false);
    } finally {
      (transcription as any).transcribeS3Media = original;
    }
  });

  it("emits document:failed when the document has no file", async () => {
    doc = { ...baseDoc, file: null } as any;
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:failed"]);
    expect(emitted[0].payload.ragStatus).to.equal("FAILED");
  });

  it("emits document:failed when no text could be extracted", async () => {
    pages = [{ pageNumber: 1, text: "   " }];
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:failed"]);
    expect(statusWrites).to.deep.equal(["FAILED"]);
  });

  it("marks a photo with no readable text READY, indexed by its AI vision description, instead of failing it", async () => {
    doc = { ...baseDoc, name: "car_accident.jpg", mimeType: "image/jpeg" } as any;
    pages = [{ pageNumber: 1, text: "" }];
    (chatWonder as any).describeImage = async () => "A silver sedan with front-end damage, parked on a residential street.";
    const embedded: string[] = [];
    (embedding as any).embedTexts = async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2]);
    };
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:ready"]);
    expect(statusWrites).to.include("READY");
    expect(statusWrites).to.not.include("FAILED");
    expect(embedded.join(" ")).to.include("A silver sedan with front-end damage");
  });

  it("still fails a PDF with no text, which is a scan OCR couldn't read", async () => {
    doc = { ...baseDoc, name: "scan.pdf", mimeType: "application/pdf" } as any;
    pages = [{ pageNumber: 1, text: "" }];
    await DocumentExtractionSvc.process("doc1");
    expect(statusWrites).to.deep.equal(["FAILED"]);
  });

  it("falls back to a vision description when an image upload has no OCR text, and resolves READY", async () => {
    doc = { ...baseDoc, name: "car_accident.jpg", mimeType: "image/jpeg" };
    pages = [{ pageNumber: 1, text: "" }]; // Textract found nothing
    let describeArgs: unknown[] = [];
    (chatWonder as any).describeImage = async (...args: unknown[]) => {
      describeArgs = args;
      return "A silver sedan with front-end damage, parked on a residential street.";
    };

    await DocumentExtractionSvc.process("doc1");

    expect(describeArgs[0]).to.equal("k/contract.pdf"); // baseDoc's s3Key, spread into this doc
    expect(statusWrites).to.include("READY");
    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:ready"]);
  });

  it("runs vision alongside OCR for an image with some text, merging both into the indexed content", async () => {
    doc = { ...baseDoc, name: "storefront.jpg", mimeType: "image/jpeg" };
    pages = [{ pageNumber: 1, text: "ACME HARDWARE - OPEN" }]; // Textract read the sign, nothing else
    let called = false;
    (chatWonder as any).describeImage = async () => {
      called = true;
      return "A storefront with a cracked front window and debris on the sidewalk.";
    };
    const embedded: string[] = [];
    (embedding as any).embedTexts = async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2]);
    };

    await DocumentExtractionSvc.process("doc1");

    expect(called).to.equal(true);
    expect(statusWrites).to.include("READY");
    expect(embedded.join(" ")).to.include("cracked front window");
    expect(embedded.join(" ")).to.include("ACME HARDWARE - OPEN");
  });

  it("starts the vision call before the download/OCR step finishes, not after it", async () => {
    doc = { ...baseDoc, name: "storefront.jpg", mimeType: "image/jpeg" };
    pages = [{ pageNumber: 1, text: "ACME HARDWARE - OPEN" }];
    const order: string[] = [];
    (chatWonder as any).describeImage = async () => {
      order.push("vision-started");
      return "A storefront with a cracked front window.";
    };
    (textExtraction as any).extractPagesFromFile = async () => {
      // If vision were still kicked off only after extraction, as before, this delay would
      // guarantee "extract-finished" is recorded first. Run concurrently, "vision-started" wins.
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("extract-finished");
      return { pages, method: "text", ocrAttempted: false };
    };

    await DocumentExtractionSvc.process("doc1");

    expect(order).to.deep.equal(["vision-started", "extract-finished"]);
  });

  it("keeps the OCR text alone when vision runs but returns nothing for an image that already has OCR text", async () => {
    doc = { ...baseDoc, name: "storefront.jpg", mimeType: "image/jpeg" };
    pages = [{ pageNumber: 1, text: "ACME HARDWARE - OPEN" }];
    (chatWonder as any).describeImage = async () => null;
    const embedded: string[] = [];
    (embedding as any).embedTexts = async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2]);
    };

    await DocumentExtractionSvc.process("doc1");

    expect(statusWrites).to.include("READY");
    expect(embedded.join(" ")).to.include("ACME HARDWARE - OPEN");
  });

  it("falls back to the generic placeholder (and still resolves READY) when the vision fallback also returns nothing", async () => {
    doc = { ...baseDoc, name: "car_accident.jpg", mimeType: "image/jpeg" };
    pages = [{ pageNumber: 1, text: "" }];
    (chatWonder as any).describeImage = async () => null;
    const embedded: string[] = [];
    (embedding as any).embedTexts = async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2]);
    };

    await DocumentExtractionSvc.process("doc1");

    expect(statusWrites).to.include("READY");
    expect(statusWrites).to.not.include("FAILED");
    expect(embedded.join(" ")).to.include(imageWithoutTextPlaceholder("car_accident.jpg"));
  });

  it("never calls the vision fallback for a non-image document with empty OCR text", async () => {
    pages = [{ pageNumber: 1, text: "   " }]; // baseDoc is application/pdf
    let called = false;
    (chatWonder as any).describeImage = async () => { called = true; return "should not happen"; };

    await DocumentExtractionSvc.process("doc1");

    expect(called).to.equal(false);
    expect(statusWrites).to.deep.equal(["FAILED"]);
  });

  it("keeps a client-supplied category on a vision-fallback document, same as any other", async () => {
    doc = { ...baseDoc, name: "car_accident.jpg", mimeType: "image/jpeg", category: "Evidence" };
    pages = [{ pageNumber: 1, text: "" }];
    (chatWonder as any).describeImage = async () => "A silver sedan with front-end damage.";

    await DocumentExtractionSvc.process("doc1");

    expect(emitted[1].event).to.equal("document:ready");
    expect(emitted[1].payload.category).to.equal("Evidence");
  });

  it("skips the vision fallback for an image over VISION_FALLBACK_MAX_BYTES without calling chat-wonder, falling back to the placeholder and resolving READY", async () => {
    const { VISION_FALLBACK_MAX_BYTES } = await import("../src/utils/ocr");
    // fileSize matches the mocked download's byte count, as it would for a real upload (both
    // reflect the same object): vision is now gated on fileSize alone, decided before the
    // download even starts, so it can run concurrently with it rather than after.
    doc = { ...baseDoc, name: "huge.jpg", mimeType: "image/jpeg", fileSize: VISION_FALLBACK_MAX_BYTES + 1 };
    (s3 as any).downloadObjectToTempFile = async () => ({
      path: "/tmp/doc1",
      bytes: VISION_FALLBACK_MAX_BYTES + 1,
      cleanup: async () => {
        cleanups += 1;
      },
    });
    pages = [{ pageNumber: 1, text: "" }];
    let called = false;
    (chatWonder as any).describeImage = async () => { called = true; return "should not happen"; };
    const embedded: string[] = [];
    (embedding as any).embedTexts = async (texts: string[]) => {
      embedded.push(...texts);
      return texts.map(() => [0.1, 0.2]);
    };

    await DocumentExtractionSvc.process("doc1");

    expect(called).to.equal(false);
    expect(statusWrites).to.include("READY");
    expect(statusWrites).to.not.include("FAILED");
    expect(embedded.join(" ")).to.include(imageWithoutTextPlaceholder("huge.jpg"));
  });

  it("emits document:failed when extraction throws a non-rate-limit error", async () => {
    (embedding as any).embedTexts = async () => {
      throw new Error("boom");
    };
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:failed"]);
  });

  describe("failure reason (#193)", () => {
    it("is PROCESSING_FAILED when the document has no file", async () => {
      doc = { ...baseDoc, file: null } as any;
      await DocumentExtractionSvc.process("doc1");
      expect(failureReasons).to.deep.equal(["PROCESSING_FAILED"]);
    });

    it("is PROCESSING_FAILED, not CORRUPTED, when a valid file has no text (a blank page, a scan OCR found nothing in)", async () => {
      pages = [{ pageNumber: 1, text: "   " }];
      await DocumentExtractionSvc.process("doc1");
      expect(failureReasons).to.deep.equal(["PROCESSING_FAILED"]);
    });

    it("is PROCESSING_FAILED when reading the file hits an AWS or disk error, not the file's fault", async () => {
      (textExtraction as any).extractPagesFromFile = async () => {
        throw Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException", $metadata: { httpStatusCode: 400 } });
      };
      await DocumentExtractionSvc.process("doc1");
      expect(failureReasons).to.deep.equal(["PROCESSING_FAILED"]);
    });

    describe("failureReasonOf", () => {
      it("blames the file only for its own errors when reading it", () => {
        expect(failureReasonOf(new Error("bad xref table"), "read")).to.equal("CORRUPTED");
        expect(failureReasonOf(new Error("Unsupported document type for extraction (mimeType=image/gif)"), "read")).to.equal("UNSUPPORTED");
        expect(failureReasonOf(Object.assign(new Error("Rate exceeded"), { $metadata: {} }), "read")).to.equal("PROCESSING_FAILED");
        expect(failureReasonOf(Object.assign(new Error("no space left"), { code: "ENOSPC" }), "read")).to.equal("PROCESSING_FAILED");
      });

      it("calls only a job Transcribe rejected UNSUPPORTED", () => {
        expect(failureReasonOf(new Error(`${TRANSCRIBE_JOB_FAILED}: The media format provided does not match`), "transcribe")).to.equal("UNSUPPORTED");
        expect(failureReasonOf(Object.assign(new Error("Rate exceeded"), { $metadata: {} }), "transcribe")).to.equal("PROCESSING_FAILED");
        expect(failureReasonOf(new Error("Timed out waiting for AWS Transcribe job"), "transcribe")).to.equal("PROCESSING_FAILED");
      });
    });

    it("is CORRUPTED when reading the file throws", async () => {
      (textExtraction as any).extractPagesFromFile = async () => {
        throw new Error("bad xref table");
      };
      await DocumentExtractionSvc.process("doc1");
      expect(statusWrites).to.deep.equal(["FAILED"]);
      expect(failureReasons).to.deep.equal(["CORRUPTED"]);
    });

    it("is PROCESSING_FAILED when a later step throws", async () => {
      (embedding as any).embedTexts = async () => {
        throw new Error("boom");
      };
      await DocumentExtractionSvc.process("doc1");
      expect(statusWrites).to.deep.equal(["FAILED"]);
      expect(failureReasons).to.deep.equal(["PROCESSING_FAILED"]);
    });

    it("writes no reason on READY", async () => {
      await DocumentExtractionSvc.process("doc1");
      expect(statusWrites).to.deep.equal(["READY"]);
      expect(failureReasons).to.deep.equal([undefined]);
    });
  });

  it("emits document:retrying and leaves the row PENDING on a 429", async () => {
    (embedding as any).embedTexts = async () => {
      throw Object.assign(new Error("rate limited"), { status: 429 });
    };
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started", "document:retrying"]);
    expect(emitted[1].payload.ragStatus).to.equal("PENDING");
    expect(statusWrites).to.deep.equal(["PENDING"]);
  });

  it("still resolves READY when the live-push layer throws — a broken socket never fails a job", async () => {
    (socketLib as any).emitToUser = () => {
      throw new Error("socket layer is broken");
    };
    await DocumentExtractionSvc.process("doc1");

    expect(statusWrites).to.include("READY");
    expect(statusWrites).to.not.include("FAILED");
  });

  it("reports the file size (row, then actual download) and removes the temp file", async () => {
    const sizes: number[] = [];
    await DocumentExtractionSvc.process("doc1", { onFileSize: (bytes) => sizes.push(bytes) });

    expect(sizes).to.deep.equal([1234, downloadedBytes]);
    expect(cleanups).to.equal(1);
  });

  it("removes the temp file even when extraction throws", async () => {
    (textExtraction as any).extractPagesFromFile = async () => {
      throw new Error("corrupt file");
    };
    await DocumentExtractionSvc.process("doc1");

    expect(cleanups).to.equal(1);
    expect(statusWrites).to.deep.equal(["FAILED"]);
  });

  it("replaces a small document's chunks in one transaction, as before", async () => {
    await DocumentExtractionSvc.process("doc1");

    expect(storageCalls).to.deep.equal(["transaction", "delete", "insert:1"]);
  });

  /** One page with `count` paragraphs → `count` chunks. */
  const manyChunks = (count: number) => [
    { pageNumber: 1, text: Array.from({ length: count }, (_, i) => `Paragraph ${i}.`).join("\n\n") },
  ];

  it("stores a document over EMBED_ROUND_CHUNKS round by round, with continuous chunk indexes", async () => {
    pages = manyChunks(EMBED_ROUND_CHUNKS + 100);
    await DocumentExtractionSvc.process("doc1");

    expect(storageCalls).to.deep.equal(["delete", `insert:${EMBED_ROUND_CHUNKS}`, "insert:100"]);
    expect(insertedIndexes).to.deep.equal(Array.from({ length: EMBED_ROUND_CHUNKS + 100 }, (_, i) => i));
    expect(statusWrites).to.include("READY");
  });

  it("deletes the partial chunks when a later round fails", async () => {
    pages = manyChunks(EMBED_ROUND_CHUNKS + 100);
    // Fails on the first chunk of round 2.
    (embedding as any).embedTexts = async (texts: string[]) => {
      if (texts.includes(`Paragraph ${EMBED_ROUND_CHUNKS}.`)) throw new Error("embedding outage");
      return texts.map(() => [0.1, 0.2]);
    };
    await DocumentExtractionSvc.process("doc1");

    expect(storageCalls).to.deep.equal(["delete", `insert:${EMBED_ROUND_CHUNKS}`, "delete"]);
    expect(statusWrites).to.deep.equal(["FAILED"]);
  });

  it("emits nothing when the document was deleted mid-extraction (P2025)", async () => {
    DocumentRepo.updateRagStatus = (async () => {
      throw new Prisma.PrismaClientKnownRequestError("gone", { code: "P2025", clientVersion: "test" });
    }) as any;
    (embedding as any).embedTexts = async () => {
      throw new Error("boom");
    };
    await DocumentExtractionSvc.process("doc1");

    expect(emitted.map((e) => e.event)).to.deep.equal(["document:started"]);
  });
});
