// src/extraction-worker.ts
// Standalone document-extraction consumer: the same DocumentExtractionQueue the API runs, in its
// own process, so its memory can be sized for large uploads (e.g. node --max-old-space-size; there
// is no upload size limit) without a large extraction being able to take the API down. Run with DOCUMENT_EXTRACTION_IN_API=false on
// the API so only this process consumes the queue (see that flag for the live-update trade-off).
import DocumentExtractionQueue from "./queues/document-extraction.queue";
import VideoAnalysisQueue from "./queues/video-analysis.queue";
import logger from "./utils/logger";
import { verifyDocumentBucketRegion } from "./utils/s3";

void verifyDocumentBucketRegion();

DocumentExtractionQueue.start();
// Video analysis runs wherever extraction does (the API too, unless DOCUMENT_EXTRACTION_IN_API=false).
VideoAnalysisQueue.start();
logger.info("Document extraction worker started");
