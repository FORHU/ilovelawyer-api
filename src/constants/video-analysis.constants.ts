/** Video analysis on gpt-6.3-astra (VideoAnalysisSvc, video analysis plan). Values marked "to
 * tune" are starting points the plan's Step 0 live test sets for real. */

/** The only model with native video analysis. A hard constant: never resolved through a model
 * policy, persona or router, because any other model is a guaranteed failure. */
export const VIDEO_MODEL = "gpt-6.3-astra";

/** LlmUsage.feature of every gpt-6.3-astra call made for a video: segments, the final analysis,
 * and their retries. */
export const VIDEO_USAGE_FEATURE = "documentVideoAnalyze";

/** Planned segment length. About 4 minutes keeps a segment's frames under the 272,000-token
 * long-context line at the plan's estimate (~50,000 tokens a minute). To tune in Step 0. */
export const VIDEO_SEGMENT_SECONDS = 240;
/** Segments overlap by this much, so an event at a boundary is seen whole in at least one. */
export const VIDEO_SEGMENT_OVERLAP_SECONDS = 5;
/** Segments analyzed at once per video; the worker backs off on 429. To tune. */
export const VIDEO_SEGMENT_CONCURRENCY = Number(process.env.VIDEO_SEGMENT_CONCURRENCY) || 4;
/** Videos one worker process analyzes at once. No video is on this app's disk (MediaConvert cuts
 * them in S3), so a run is mostly waiting on chat-wonder. */
export const VIDEO_JOB_CONCURRENCY = Number(process.env.VIDEO_JOB_CONCURRENCY) || 3;

/** Still frames MediaConvert saves of each segment, a second, when it cuts it. gpt-6.3-astra reads
 * the frames (and the segment's audio) for the time ranges it asks about; chat-wonder only picks
 * the files, so no server decodes video. To tune in Step 0. */
export const VIDEO_FRAME_FPS = Number(process.env.VIDEO_FRAME_FPS) || 2;
/** JPEG quality of those frames (1 to 100). */
export const VIDEO_FRAME_QUALITY = 80;
/** Most frame links one media request returns (5 minutes at 2 a second); a longer range is
 * spread evenly over its frames. */
export const VIDEO_MEDIA_MAX_FRAMES = 600;
/** How long the presigned frame and sound links handed to chat-wonder last. */
export const VIDEO_MEDIA_URL_TTL_S = 30 * 60;

/** Tries at cutting one segment with MediaConvert before the job fails for good. */
export const VIDEO_CUT_MAX_ATTEMPTS = 3;
/** How often a run checks on MediaConvert while it waits for segments to be cut. */
export const VIDEO_CUT_POLL_MS = 15_000;
/** How long one run waits with no segment cut before it lets the message go and looks later
 * (not counted as an attempt). */
export const VIDEO_CUT_WAIT_MAX_MS = 60 * 60_000;
/** How long a mov/avi/mkv audio pull for transcription may take. */
export const VIDEO_AUDIO_PULL_MAX_MS = 60 * 60_000;

/** Queue attempts before the dead-letter queue (5 attempts, about 2.5 hours of waiting). */
export const VIDEO_MAX_ATTEMPTS = 5;
/** Wait after failed attempt 1, 2, 3, 4. Longer than SQS's 15-minute message delay, so they are
 * set with ChangeMessageVisibility (up to 12 hours). */
export const VIDEO_RETRY_DELAYS_S = [60, 5 * 60, 30 * 60, 2 * 60 * 60];

/** The worker's message visibility, renewed every third of it while a video runs. */
export const VIDEO_VISIBILITY_TIMEOUT_S = 15 * 60;
/** SQS hides a message for at most 12 hours from its first receipt, and extending doesn't reset
 * that. Past this age the worker hands the job to a fresh message and deletes the old one. */
export const VIDEO_MESSAGE_HANDOFF_AFTER_MS = 11 * 60 * 60_000;
/** The job row's lease; renewed with the message heartbeat. */
export const VIDEO_JOB_LEASE_MS = 10 * 60_000;
/** The longest ChangeMessageVisibility SQS accepts. */
export const SQS_MAX_VISIBILITY_S = 12 * 60 * 60;

/** Rough input cost of a minute of video at the plan's estimate (2 frames a second, ~400 tokens a
 * frame, $8 per million): an estimate, not OpenAI's figure. Checked against the ledger. */
export const VIDEO_COST_PER_MINUTE_USD = Number(process.env.VIDEO_COST_PER_MINUTE_USD) || 0.4;
/** A video whose estimate passes this is "big": analyzed only in a tenant that allows big videos
 * (the "Allow big videos" setting in ilovelawyer-admin). About an hour of footage. */
export const VIDEO_BIG_COST_USD = Number(process.env.VIDEO_BIG_COST_USD) || 25;

/** One segment call: a segment is a few minutes, read through video_read, retried inside chat-wonder. */
export const VIDEO_SEGMENT_TIMEOUT_MS = 15 * 60_000;
/** The final analysis makes several calls (chapters, draft, second looks, timestamp check). */
export const VIDEO_FINAL_TIMEOUT_MS = 45 * 60_000;

/** Why a job is held as PENDING. */
export const VIDEO_HOLD_REASONS = {
  consent: "CONSENT",
  bigVideo: "BIG_VIDEO",
  orgMonthlyCap: "ORG_MONTHLY_CAP",
  userMonthlyLimit: "USER_MONTHLY_LIMIT",
  tenantMonthlyLimit: "TENANT_MONTHLY_LIMIT",
  /** Set aside: no file, a KR video, or a failed transcript. Extraction queues it again. */
  notAnalyzable: "NOT_ANALYZABLE",
} as const;
/** Holds that end with the month: the sweep re-queues them once a new month starts. */
export const VIDEO_MONTHLY_HOLD_REASONS: string[] = [
  VIDEO_HOLD_REASONS.orgMonthlyCap,
  VIDEO_HOLD_REASONS.userMonthlyLimit,
  VIDEO_HOLD_REASONS.tenantMonthlyLimit,
];

/** Container extensions AWS Transcribe doesn't take: MediaConvert pulls their audio track out to
 * M4A in S3, and that is transcribed instead. */
export const VIDEO_AUDIO_EXTRACT_EXTENSIONS = ["mov", "avi", "mkv"];
