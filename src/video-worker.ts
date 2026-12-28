// src/video-worker.ts
// The video worker: VideoAnalysisQueue on its own, on its own instance, so long video jobs (and
// their waiting on the ffmpeg Lambda function and chat-wonder) never run on the API's server. It
// holds no video: the function cuts the parts S3 to S3, and chat-wonder reads them through the API's
// presigned links. Run with VIDEO_WORKER_SEPARATE=true on the API and the extraction worker, so only
// this process consumes the video analysis queue. Same image as the API: `npm run start:video-worker`.
import VideoAnalysisQueue from "./queues/video-analysis.queue";
import logger from "./utils/logger";
import { verifyDocumentBucketRegion } from "./utils/s3";
import { relayVideoProgressThroughDatabase } from "./lib/video-progress-relay";

void verifyDocumentBucketRegion();
// No browser connects here: progress goes to the API through Postgres (src/lib/video-progress-relay.ts).
relayVideoProgressThroughDatabase();

VideoAnalysisQueue.start();
logger.info("Video worker started");
