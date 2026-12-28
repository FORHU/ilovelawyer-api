import { scheduleFileCleanup } from "./queues/file-cleanup.queue";
import { scheduleFinancialRetention } from "./queues/financial-retention.queue";
// src/server.ts
import app from "./app";
import DocumentExtractionQueue from "./queues/document-extraction.queue";
import AudioOverviewQueue from "./queues/audio-overview.queue";
import CitationExtractionQueue from "./queues/citation-extraction.queue";
import AiGenerationQueue from "./queues/ai-generation.queue";
import CaseGraphPromotionQueue from "./queues/case-graph-promotion.queue";
import ChatGenerationQueue, { ClientChatGenerationQueue, startStalePendingChatSweep } from "./queues/chat-generation.queue";
import IntakeChatGenerationQueue, { startIntakeStalePendingSweep } from "./queues/intake-chat-generation.queue";
import EventReminderQueue from "./queues/event-reminder.queue";
import AccountDeletionQueue from "./queues/account-deletion.queue";
import DictationSweepQueue from "./queues/dictation-sweep.queue";
import ConsultationDeletionQueue from "./queues/consultation-deletion.queue";
import { startClientCaseDeletion } from "./queues/client-case-deletion.queue";
import OrganizationDeletionQueue from "./queues/organization-deletion.queue";
import GoogleCalendarSyncQueue from "./queues/google-calendar-sync.queue";
import CaseCopyQueue from "./queues/case-copy.queue";
import SecurityAuditRetentionQueue from "./queues/security-audit-retention.queue";
import TrialGuestPurgeQueue from "./queues/trial-guest-purge.queue";
import ClientRequestSweepQueue from "./queues/client-request-sweep.queue";
import SupportTicketSweepQueue from "./queues/support-ticket-sweep.queue";
import PlanTrialSweepQueue from "./queues/plan-trial-sweep.queue";
import VideoAnalysisQueue from "./queues/video-analysis.queue";

import { DOCUMENT_EXTRACTION_IN_API, FREE_CREDIT_USD, PORT, VIDEO_WORKER_SEPARATE } from "./config";
import logger from "./utils/logger";
import { fieldEncryptionStatus } from "./utils/field-crypto";
import { confidenceViewEnabled } from "./utils/message-confidence";
import { verifyDocumentBucketRegion } from "./utils/s3";
import LlmUsageSvc from "./services/llm-usage.service";
import EngagementEvidenceSvc from "./services/engagement-evidence.service";
import PushSvc from "./services/push.service";
import { listenForVideoProgress } from "./lib/video-progress-relay";

void verifyDocumentBucketRegion();

// Every Jev call (jevAsk) records its token usage in the LLM usage ledger (#403).
LlmUsageSvc.registerJevRecorder();

// Off when a separate extraction worker consumes the queue instead (see DOCUMENT_EXTRACTION_IN_API).
if (DOCUMENT_EXTRACTION_IN_API) DocumentExtractionQueue.start();
// Video analysis on gpt-6.3-astra, wherever extraction runs, unless the video worker runs on its own
// instance (VIDEO_WORKER_SEPARATE, src/video-worker.ts); off when VIDEO_ANALYSIS_QUEUE_URL is unset
// (see VideoAnalysisQueue). It holds no video on disk: the ffmpeg Lambda function cuts the segments.
if (DOCUMENT_EXTRACTION_IN_API && !VIDEO_WORKER_SEPARATE) VideoAnalysisQueue.start();
// With the video worker on its own instance, its progress events come through Postgres.
if (VIDEO_WORKER_SEPARATE) listenForVideoProgress();
let processingSharedEvidence = false;
setInterval(() => {
  if (processingSharedEvidence) return;
  processingSharedEvidence = true;
  void EngagementEvidenceSvc.processNext()
    .catch(error => logger.warn("Shared evidence poll failed", { kind: error instanceof Error ? error.name : "unknown" }))
    .finally(() => { processingSharedEvidence = false; });
}, 5000).unref();
AudioOverviewQueue.start();
CitationExtractionQueue.start();
AiGenerationQueue.start();
CaseGraphPromotionQueue.start();
ChatGenerationQueue.start();
startStalePendingChatSweep();
// ClientCaseSvc.sendMessage now dispatches to IntakeChatGenerationQueue below, a fully separate
// pipeline — nothing enqueues to ClientChatGenerationQueue's queue anymore. Still started here
// anyway, on purpose: any job already sitting on that queue from before this deploy (sent under
// the old code) would otherwise be stranded with no consumer, and its sender would wait forever
// for a reply that never comes. Safe to stop once that queue is confirmed drained.
ClientChatGenerationQueue.start();
IntakeChatGenerationQueue.start();
startIntakeStalePendingSweep();
EventReminderQueue.start();
AccountDeletionQueue.start();
ConsultationDeletionQueue.start();
startClientCaseDeletion();
scheduleFileCleanup();
scheduleFinancialRetention();
OrganizationDeletionQueue.start();
GoogleCalendarSyncQueue.start();
CaseCopyQueue.start();
SecurityAuditRetentionQueue.start();
TrialGuestPurgeQueue.start();
ClientRequestSweepQueue.start();
SupportTicketSweepQueue.start();
PlanTrialSweepQueue.start();
DictationSweepQueue.start();

// A deploy that changed a client privacy notice revision tells that market's phones (best effort).
void PushSvc.announcePrivacyRevisions();

if (FREE_CREDIT_USD === null) logger.error("FREE_CREDIT_USD is not set: new accounts get no free AI credit and are not limited");

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Server is running on http://0.0.0.0:${PORT}`);
  const encryption = fieldEncryptionStatus();
  const state = encryption.enabled && encryption.keyConfigured ? "ON" : encryption.enabled ? "ENABLED BUT NO VALID KEY (privileged notes and chat messages cannot be saved)" : "OFF";
  logger.info(`Field encryption (privileged notes, document text, chat messages): ${state}`, encryption);
  // Logged once, at boot, specifically because this flag is read from process.env with no
  // validation anywhere else: a wrong or missing deploy-time variable name resolves to false
  // with zero errors and zero other log lines. This is the only place the resolved value is
  // ever visible, so an env mismatch shows up immediately in the first lines of every deploy's
  // logs instead of silently disabling the feature for an unbounded amount of time.
  logger.info(`Confidence view: ${confidenceViewEnabled() ? "ON" : "OFF"}`);
});
