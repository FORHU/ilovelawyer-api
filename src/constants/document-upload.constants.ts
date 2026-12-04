/** Max files per presign or confirm request. The client chunks larger sets into batches of this size. */
export const DOCUMENT_UPLOAD_BATCH_MAX = 50;

/** Max total bytes of one upload. There is no separate per-file cap, so this is also the largest
 * single file. Known limitation: the server can only see one presign/confirm request (up to
 * DOCUMENT_UPLOAD_BATCH_MAX files) at a time, so it enforces this per request — a selection the
 * web app splits across several requests is held to 1 GB in total only by the web app itself. */
export const DOCUMENT_UPLOAD_BATCH_MAX_BYTES = 1024 ** 3;

/** Max ids per bulk archive-state request (documents or cases) — mass "Select All" restore/archive
 * from the UI is bounded by this, same as an upload batch, so one request can't ask for an
 * unbounded Promise.allSettled fan-out. */
export const BULK_ACTION_MAX = 50;

/** Document Analysis / case evidence upload's declared supported formats. The client already
 * filters to these before ever calling presign/create, but that's advisory only — anyone can
 * call the API directly, so this is the authoritative check (enforced via filename extension in
 * document.validation.ts / case.validation.ts). */
export const ALLOWED_DOCUMENT_EXTENSIONS = ["pdf", "doc", "docx", "xlsx", "xlsm", "xlam", "txt", "jpg", "jpeg", "png", "webp", "heic", "mp3", "mp4", "m4a", "wav", "webm"];

/** Audio/video evidence — no text layer to extract, so the extraction pipeline transcribes these
 * with AWS Transcribe (see DocumentExtractionSvc) and indexes the transcript instead. */
// webm: a voice memo recorded in Chrome (the evidence step); Safari records mp4.
export const MEDIA_DOCUMENT_EXTENSIONS = ["mp3", "mp4", "m4a", "wav", "webm"];
export const MEDIA_DOCUMENT_MIME_TYPES = [
  "audio/mpeg", "audio/mp3", "video/mp4", "audio/mp4",
  "audio/x-m4a", "audio/m4a", "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/webm", "video/webm",
];

export const ALLOWED_DOCUMENT_FILENAME_PATTERN = new RegExp(
  `\\.(${ALLOWED_DOCUMENT_EXTENSIONS.join("|")})$`,
  "i",
);

/** Prisma interactive-transaction timeout for bulk File+Document inserts. */
export const DOCUMENT_CONFIRM_TX_TIMEOUT_MS = 30_000;

/** Deepest a folder may sit: a top-level folder is depth 1 (see FolderSvc). */
export const FOLDER_MAX_DEPTH = 10;

/** Longest folder name, matching the Folder_name_check constraint in the add_folders migration. */
export const FOLDER_NAME_MAX_LENGTH = 255;

/** Storage a lawyer with no tier (User.paymentPlanId null: firm members, unsubscribed) may use:
 * Standard's 15 GB (decided 2026-12-04). See StorageQuotaSvc. */
export const DEFAULT_STORAGE_LIMIT_BYTES = 15 * 1024 ** 3;

/** A lawyer upload's grant and URL last long enough for the file at this slow-line rate
 * (bytes/second) plus an hour, between 1 and 24 hours. */
export const LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND = 512 * 1024;
export const LAWYER_UPLOAD_MAX_EXPIRY_SECONDS = 24 * 3600;

/** Files above this go up in parts (S3 multipart upload), which a single PUT can't do past 5 GB
 * and which lets a failed part be retried alone. */
export const MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024;
/** Default part size; raised for huge files to stay within S3's 10,000 parts. */
export const MULTIPART_PART_BYTES = 100 * 1024 * 1024;
export const S3_MAX_PARTS = 10_000;
/** Largest object S3 stores. */
export const S3_MAX_OBJECT_BYTES = 5 * 1024 ** 4;
