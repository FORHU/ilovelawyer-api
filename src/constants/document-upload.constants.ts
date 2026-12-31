import { MEDIACONVERT_ROLE_ARN } from "../config";

/** Max files per presign or confirm request: how the apps chunk a selection, not a limit on uploads. There is no
 * size limit on uploads at all (decided 2026-12-04 for lawyers, 2026-12-07 for clients). */
export const DOCUMENT_UPLOAD_BATCH_MAX = 50;

/** Max ids per bulk archive-state request (documents or cases) — mass "Select All" restore/archive
 * from the UI is bounded by this, same as an upload batch, so one request can't ask for an
 * unbounded Promise.allSettled fan-out. */
export const BULK_ACTION_MAX = 50;

/** Document Analysis / case evidence upload's declared supported formats. The client already
 * filters to these before ever calling presign/create, but that's advisory only — anyone can
 * call the API directly, so this is the authoritative check (enforced via filename extension in
 * document.validation.ts / case.validation.ts). */
/** mov (the iPhone's default), avi and mkv (common in CCTV exports). AWS Transcribe doesn't take
 * them, so MediaConvert pulls their sound out first: they are accepted only where MediaConvert is
 * set up (MEDIACONVERT_ROLE_ARN), and refused at upload elsewhere as before, rather than accepted
 * and then failed. */
export const VIDEO_CONTAINER_EXTENSIONS = MEDIACONVERT_ROLE_ARN ? ["mov", "avi", "mkv"] : [];

export const ALLOWED_DOCUMENT_EXTENSIONS = ["pdf", "doc", "docx", "xlsx", "xlsm", "xlam", "txt", "jpg", "jpeg", "png", "webp", "heic", "mp3", "mp4", "m4a", "wav", "webm", ...VIDEO_CONTAINER_EXTENSIONS];

/** What a client may upload: everything above except the macro-enabled Excel formats (xlsm, xlam).
 * Lawyers keep the full list. GET /api/client/limits reports this one, and the client app's form,
 * Documents tab and chats all read it from there. */
export const CLIENT_DOCUMENT_EXTENSIONS = ALLOWED_DOCUMENT_EXTENSIONS.filter((ext) => ext !== "xlsm" && ext !== "xlam");

/** Audio/video evidence — no text layer to extract, so the extraction pipeline transcribes these
 * with AWS Transcribe (see DocumentExtractionSvc) and indexes the transcript instead. */
// webm: a voice memo recorded in Chrome (the evidence step); Safari records mp4. mov is the iPhone's
// default; avi and mkv are common in CCTV exports. AWS Transcribe doesn't take those three, so their
// audio track is pulled out first (VIDEO_AUDIO_EXTRACT_EXTENSIONS).
export const MEDIA_DOCUMENT_EXTENSIONS = ["mp3", "mp4", "m4a", "wav", "webm", ...VIDEO_CONTAINER_EXTENSIONS];
export const MEDIA_DOCUMENT_MIME_TYPES = [
  "audio/mpeg", "audio/mp3", "video/mp4", "audio/mp4",
  "audio/x-m4a", "audio/m4a", "audio/wav", "audio/x-wav", "audio/wave", "audio/vnd.wave", "audio/webm", "video/webm",
  "video/quicktime", "video/x-msvideo", "video/avi", "video/x-matroska",
];

/** The media above that has a picture: analyzed by gpt-6.3-astra (VideoAnalysisSvc) once its
 * transcript is indexed. */
export const VIDEO_DOCUMENT_EXTENSIONS = ["mp4", "webm", "mov", "avi", "mkv"];
export const VIDEO_DOCUMENT_MIME_TYPES = ["video/mp4", "video/webm", "video/quicktime", "video/x-msvideo", "video/avi", "video/x-matroska"];

export const ALLOWED_DOCUMENT_FILENAME_PATTERN = new RegExp(
  `\\.(${ALLOWED_DOCUMENT_EXTENSIONS.join("|")})$`,
  "i",
);

export const CLIENT_DOCUMENT_FILENAME_PATTERN = new RegExp(
  `\\.(${CLIENT_DOCUMENT_EXTENSIONS.join("|")})$`,
  "i",
);

/** Prisma interactive-transaction timeout for bulk File+Document inserts. */
export const DOCUMENT_CONFIRM_TX_TIMEOUT_MS = 30_000;

/** Deepest a folder may sit: a top-level folder is depth 1 (see FolderSvc). */
export const FOLDER_MAX_DEPTH = 10;

/** Longest folder name, matching the Folder_name_check constraint in the add_folders migration. */
export const FOLDER_NAME_MAX_LENGTH = 255;


/** A lawyer upload's grant and URL last long enough for the file at this slow-line rate
 * (bytes/second) plus an hour, between 1 and 24 hours. */
export const LAWYER_UPLOAD_MIN_RATE_BYTES_PER_SECOND = 512 * 1024;
export const LAWYER_UPLOAD_MAX_EXPIRY_SECONDS = 24 * 3600;

/** Files above this go up in parts (S3 multipart upload), which a single PUT can't do past 5 GB
 * and which lets a failed part be retried alone.
 *
 * Changing this or MULTIPART_PART_BYTES while uploads are in flight (grants last up to a day): a
 * grant made before the change keeps its own part size (DocumentUploadGrant.partSize), so its
 * completion still checks the parts it was signed for. A grant made before partSize existed has
 * none, and is checked against the current constants: change them only when no such grant is
 * open, or its upload fails with MULTIPART_INCOMPLETE. */
export const MULTIPART_THRESHOLD_BYTES = 100 * 1024 * 1024;
/** Default part size; raised for huge files to stay within S3's 10,000 parts. See the note on
 * MULTIPART_THRESHOLD_BYTES before changing it. */
export const MULTIPART_PART_BYTES = 100 * 1024 * 1024;
export const S3_MAX_PARTS = 10_000;
