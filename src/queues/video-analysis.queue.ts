import VideoAnalysisSvc, { type VideoRunOutcome } from "../services/video-analysis.service";
import VideoAnalysisRepo from "../repositories/video-analysis.repository";
import { changeMessageVisibility, deleteMessage, receiveMessages, sendMessage, withVisibilityHeartbeat, type ReceivedMessage } from "../lib/sqs";
import { VIDEO_ANALYSIS_DLQ_URL, VIDEO_ANALYSIS_QUEUE_URL } from "../config";
import {
  SQS_MAX_VISIBILITY_S,
  VIDEO_JOB_CONCURRENCY,
  VIDEO_MESSAGE_HANDOFF_AFTER_MS,
  VIDEO_VISIBILITY_TIMEOUT_S,
} from "../constants/video-analysis.constants";
import logger from "../utils/logger";

/** How long a message waits before another look when another worker holds its job. */
/** SendMessage's DelaySeconds ceiling. */
const SQS_MAX_DELAY_S = 15 * 60;
/** Re-sends jobs whose message may have been lost (enqueue failed, a worker died). */
const STALE_SWEEP_INTERVAL_MS = 10 * 60_000;
const STALE_AFTER_MS = 30 * 60_000;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Seconds a message can still be hidden, counted from SQS's first receipt (12-hour ceiling). */
export function visibilityLeftS(firstReceivedAt: number | undefined, now = Date.now()): number {
  const first = firstReceivedAt ?? now;
  return Math.max(0, SQS_MAX_VISIBILITY_S - Math.ceil((now - first) / 1000) - 60);
}

/**
 * The video analysis queue (video analysis plan, "Dead-letter queue"). One message drives one video
 * for as long as it takes: the worker renews the message's visibility every few minutes and holds a
 * lease on the VideoAnalysisJob row, so no second worker picks the same video up. A failed attempt
 * hides the message for its retry delay (1 min, 5 min, 30 min, 2 h) with ChangeMessageVisibility,
 * since SendMessage delays stop at 15 minutes; a delay that would pass the 12-hour ceiling, and a
 * long run nearing it, go on a fresh message instead. After VIDEO_MAX_ATTEMPTS, or a permanent
 * failure, the message moves to the dead-letter queue (VIDEO_ANALYSIS_DLQ_URL), whose CloudWatch
 * alarm tells someone. A re-drive resumes the job from its first unfinished segment.
 *
 * Off when VIDEO_ANALYSIS_QUEUE_URL is unset: videos are then transcribed only.
 */
export default class VideoAnalysisQueue {
  private static running = false;
  private static active = 0;

  static start(): void {
    if (this.running) return;
    if (!VIDEO_ANALYSIS_QUEUE_URL) {
      logger.info("Video analysis queue: VIDEO_ANALYSIS_QUEUE_URL is not set, video analysis is off");
      return;
    }
    this.running = true;
    void this.fetchLoop();
    void this.sweepLoop();
  }

  private static async fetchLoop(): Promise<void> {
    while (this.running) {
      const available = VIDEO_JOB_CONCURRENCY - this.active;
      if (available <= 0) {
        await sleep(500);
        continue;
      }
      const messages = await receiveMessages(VIDEO_ANALYSIS_QUEUE_URL, available, VIDEO_VISIBILITY_TIMEOUT_S);
      for (const message of messages) this.runOne(message);
    }
  }

  private static async sweepLoop(): Promise<void> {
    while (this.running) {
      await sleep(STALE_SWEEP_INTERVAL_MS);
      if (!this.running) return;
      try {
        const stale = await VideoAnalysisRepo.findStale(STALE_AFTER_MS);
        for (const job of stale) await sendMessage(VIDEO_ANALYSIS_QUEUE_URL, job.documentId);
        if (stale.length) logger.info("Video analysis queue: re-sent stale jobs", { count: stale.length });
        const released = await VideoAnalysisSvc.releaseMonthlyHolds();
        if (released) logger.info("Video analysis queue: re-queued jobs held by last month's limits", { count: released });
      } catch (err) {
        logger.error("Video analysis queue: stale sweep failed", { err });
      }
    }
  }

  private static runOne(message: ReceivedMessage): void {
    this.active += 1;
    const documentId = message.body.trim();
    const firstReceivedAt = message.firstReceivedAt ?? Date.now();
    const ctx = { shouldHandOff: () => Date.now() - firstReceivedAt > VIDEO_MESSAGE_HANDOFF_AFTER_MS };

    void withVisibilityHeartbeat(VIDEO_ANALYSIS_QUEUE_URL, message.receiptHandle, VIDEO_VISIBILITY_TIMEOUT_S, () => VideoAnalysisSvc.run(documentId, ctx))
      .catch((err): VideoRunOutcome => {
        logger.error("Video analysis queue: run threw", { err, documentId });
        return { kind: "retry", inSeconds: 60 };
      })
      .then((outcome) => this.settle(message, documentId, firstReceivedAt, outcome))
      .catch((err) => logger.error("Video analysis queue: could not settle the message", { err, documentId }))
      .finally(() => {
        this.active -= 1;
      });
  }

  /** Acts on what a run came to. */
  static async settle(
    message: ReceivedMessage,
    documentId: string,
    firstReceivedAt: number,
    outcome: VideoRunOutcome,
    urls = { queue: VIDEO_ANALYSIS_QUEUE_URL, dlq: VIDEO_ANALYSIS_DLQ_URL },
  ): Promise<void> {
    const url = urls.queue;
    switch (outcome.kind) {
      case "done":
      case "held":
      case "gone":
      // Another run holds the job's lease: this message is a duplicate (a stale-sweep resend, a
      // release of held jobs). The lease holder's own message settles the job, and the stale sweep
      // resends if that run dies, so the duplicate goes. Kept, it would come back every few
      // minutes and count toward the queue's maxReceiveCount until SQS moved it to the DLQ.
      case "busy":
        await deleteMessage(url, message.receiptHandle);
        return;
      case "dead_letter":
        if (urls.dlq) await sendMessage(urls.dlq, documentId);
        else logger.error("Video analysis queue: no VIDEO_ANALYSIS_DLQ_URL; the job stays DEAD_LETTER in the database", { documentId });
        await deleteMessage(url, message.receiptHandle);
        return;
      case "handoff":
        await sendMessage(url, documentId);
        await deleteMessage(url, message.receiptHandle);
        return;
      case "retry": {
        const wait = outcome.inSeconds;
        if (wait <= visibilityLeftS(firstReceivedAt)) {
          await changeMessageVisibility(url, message.receiptHandle, wait);
        } else {
          // Past what this message can still be hidden for: a fresh one, delayed as far as SQS allows.
          // When it arrives early, VideoAnalysisSvc.run sees nextAttemptAt and hides it again.
          await sendMessage(url, documentId, Math.min(wait, SQS_MAX_DELAY_S));
          await deleteMessage(url, message.receiptHandle);
        }
        return;
      }
    }
  }
}
