import { S3Client, PutObjectCommand, GetObjectCommand, CopyObjectCommand, DeleteObjectCommand, DeleteObjectsCommand, HeadBucketCommand, HeadObjectCommand, ListObjectsV2Command, CreateMultipartUploadCommand, UploadPartCommand, CompleteMultipartUploadCommand, AbortMultipartUploadCommand, ListPartsCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import jwt from "jsonwebtoken";
import type { Readable } from "stream";
import { pipeline } from "stream/promises";
import { createWriteStream } from "fs";
import { mkdtemp, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { AWS_S3_BUCKET, AWS_S3_ENDPOINT, AWS_S3_REGION, CLOUDFRONT_URL, FILE_TOKEN_SECRET, MULTIPART_FAIL_COMPLETE_ONCE } from "../config";
import { awsCredentials } from "../lib/aws-client-config";
import { getRequestContext } from "../lib/request-context";
import logger from "./logger";

const client = new S3Client({
  region: AWS_S3_REGION,
  ...awsCredentials,
  // Local dev only (see AWS_S3_ENDPOINT) — redirects at a per-developer LocalStack instead of
  // real AWS S3. forcePathStyle is required for LocalStack: it doesn't do virtual-hosted-style
  // buckets.
  ...(AWS_S3_ENDPOINT ? { endpoint: AWS_S3_ENDPOINT, forcePathStyle: true } : {}),
  // SDK v3 defaults checksums into PutObject signatures; browsers don't send those
  // headers on fetch PUT, so S3 returns 403 which Chrome surfaces as a CORS error.
  requestChecksumCalculation: "WHEN_REQUIRED",
  responseChecksumValidation: "WHEN_REQUIRED",
});

// An hour, not minutes: a batch presigns up to DOCUMENT_UPLOAD_BATCH_MAX URLs at once but the
// browser PUTs only a few at a time, so with large files (there is no size limit) the last PUTs in a
// batch can start well after the first. S3 checks expiry when a PUT starts, not when it ends.
const PRESIGN_EXPIRY_SECONDS = 3600;

export function s3UrlForKey(key: string): string {
  if (CLOUDFRONT_URL) {
    return `${CLOUDFRONT_URL.replace(/\/+$/, "")}/${key}`;
  }
  if (AWS_S3_ENDPOINT) {
    return `${AWS_S3_ENDPOINT.replace(/\/+$/, "")}/${AWS_S3_BUCKET}/${key}`;
  }
  return `https://${AWS_S3_BUCKET}.s3.${AWS_S3_REGION}.amazonaws.com/${key}`;
}

export async function uploadToS3(key: string, body: Buffer, contentType: string): Promise<string> {
  if (!AWS_S3_BUCKET) {
    throw new Error("AWS_S3_BUCKET is not configured");
  }

  await client.send(
    new PutObjectCommand({
      Bucket: AWS_S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
    }),
  );

  return s3UrlForKey(key);
}

/** The s3:// address of an object, as AWS Elemental MediaConvert takes it for input and output. */
export function s3UriForKey(key: string): string {
  if (!AWS_S3_BUCKET) throw new Error("AWS_S3_BUCKET is not configured");
  return `s3://${AWS_S3_BUCKET}/${key}`;
}

/** An object's size and ETag (S3 HeadObject), without reading it. */
export async function headObjectInfo(key: string): Promise<{ size: number | null; etag: string | null }> {
  const res = await client.send(new HeadObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
  return { size: res.ContentLength ?? null, etag: res.ETag ? res.ETag.replace(/"/g, "") : null };
}

/** `length` bytes of an object from `offset` (a ranged read), held in memory: for reading a video's
 * header without downloading the video. */
export async function readObjectRange(key: string, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const res = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key, Range: `bytes=${offset}-${offset + length - 1}` }));
  const chunks: Buffer[] = [];
  for await (const chunk of res.Body as Readable) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Removes one object. Callers that clean up after themselves decide what a failure means. */
export async function deleteFromS3(key: string): Promise<void> {
  if (!AWS_S3_BUCKET) throw new Error("AWS_S3_BUCKET is not configured");
  await client.send(new DeleteObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
}

/** Every object under a prefix, with when it was last written. For cleanup sweeps. */
export async function listS3Objects(prefix: string): Promise<{ key: string; lastModified: Date }[]> {
  if (!AWS_S3_BUCKET) throw new Error("AWS_S3_BUCKET is not configured");
  const found: { key: string; lastModified: Date }[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: AWS_S3_BUCKET, Prefix: prefix, ContinuationToken: token }));
    for (const item of page.Contents ?? []) {
      if (item.Key && item.LastModified) found.push({ key: item.Key, lastModified: item.LastModified });
    }
    token = page.NextContinuationToken;
  } while (token);
  return found;
}

/** The "folders" one level under a prefix (S3's CommonPrefixes, with Delimiter "/"), each ending
 * in "/". Lists one entry per folder rather than every object in it. */
export async function listS3Folders(prefix: string): Promise<string[]> {
  if (!AWS_S3_BUCKET) throw new Error("AWS_S3_BUCKET is not configured");
  const found: string[] = [];
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: AWS_S3_BUCKET, Prefix: prefix, Delimiter: "/", ContinuationToken: token }));
    for (const p of page.CommonPrefixes ?? []) if (p.Prefix) found.push(p.Prefix);
    token = page.NextContinuationToken;
  } while (token);
  return found;
}

/** Removes every object under a prefix, a page (up to 1,000 keys) at a time with DeleteObjects,
 * never holding more than one page in memory. Returns how many were removed. */
export async function deleteS3Prefix(prefix: string): Promise<number> {
  if (!AWS_S3_BUCKET) throw new Error("AWS_S3_BUCKET is not configured");
  if (!prefix || !prefix.endsWith("/")) throw new Error("deleteS3Prefix needs a folder prefix ending in /");
  let removed = 0;
  let token: string | undefined;
  do {
    const page = await client.send(new ListObjectsV2Command({ Bucket: AWS_S3_BUCKET, Prefix: prefix, ContinuationToken: token }));
    const keys = (page.Contents ?? []).map((item) => item.Key).filter((k): k is string => !!k);
    if (keys.length) {
      const res = await client.send(new DeleteObjectsCommand({ Bucket: AWS_S3_BUCKET, Delete: { Objects: keys.map((Key) => ({ Key })), Quiet: true } }));
      removed += keys.length - (res.Errors?.length ?? 0);
    }
    token = page.NextContinuationToken;
  } while (token);
  return removed;
}

/** Server-side copy within the bucket — the bytes never pass through the API. */
export async function copyS3Object(sourceKey: string, destinationKey: string, versionId?: string): Promise<void> {
  if (!AWS_S3_BUCKET) {
    throw new Error("AWS_S3_BUCKET is not configured");
  }
  await client.send(
    new CopyObjectCommand({
      Bucket: AWS_S3_BUCKET,
      Key: destinationKey,
      // CopySource is "<bucket>/<key>", URL-encoded per path segment.
      CopySource: `${AWS_S3_BUCKET}/${sourceKey.split("/").map(encodeURIComponent).join("/")}${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`,
    }),
  );
}

/** Presigned PUT the client uploads its file bytes to directly, bypassing the API. With
 * `contentLength`, the size is signed into the URL (as the content-length header), so S3 rejects
 * a PUT of any other size with a 403 — the declared size the batch limit was checked against
 * can't be swapped for a bigger file. Without it (older clients), any size is accepted. */
/** `expiresIn` (seconds) defaults to an hour; a large lawyer upload asks for longer (LawyerUploadSvc). */
export async function getPresignedUploadUrl(key: string, contentType: string, contentLength?: number, expiresIn = PRESIGN_EXPIRY_SECONDS): Promise<string> {
  const command = new PutObjectCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
    ContentType: contentType,
    ...(contentLength !== undefined ? { ContentLength: contentLength } : {}),
  });
  return getSignedUrl(client, command, {
    expiresIn,
    ...(contentLength !== undefined ? { signableHeaders: new Set(["content-length"]) } : {}),
  });
}

const GET_PRESIGN_EXPIRY_SECONDS = 3600;

/** The bucket has no public-read policy, so File.fileUrl (a bare S3 URL) 403s in a browser —
 * this signs a short-lived GET on read instead. Local signature computation only, no AWS call.
 * Only FilesSvc.resolve (behind GET /files/resolve) should call this now — everywhere else
 * should call getProxyFileUrl below so the S3 host/signature never reach the browser. */
export function getPresignedGetUrl(
  key: string,
  expiresIn: number = GET_PRESIGN_EXPIRY_SECONDS,
  downloadFilename?: string,
  disposition: "attachment" | "inline" = "attachment",
): Promise<string> {
  const command = new GetObjectCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
    // The S3 key is a UUID, and browsers ignore <a download> on cross-origin URLs, so without
    // this the saved file is named after the key. RFC 6266: ASCII fallback + UTF-8 filename*.
    ...(downloadFilename && {
      ResponseContentDisposition: `${disposition}; filename="${downloadFilename.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(downloadFilename)}`,
    }),
  });
  return getSignedUrl(client, command, { expiresIn });
}

const FILE_TOKEN_EXPIRY_SECONDS = 3600;

/** What a file link points at, for the security audit log's file.accessed row — a kind and ids,
 * never the filename or key (rows outlive the case). A link without one (avatars) isn't logged. */
export interface FileLinkAudit {
  kind: "document" | "case_brief" | "generated_document" | "audio_overview" | "evidence_draft";
  id?: string;
  caseId?: string | null;
}

export interface FileTokenPayload {
  s3Key: string;
  filename?: string;
  disposition: "attachment" | "inline";
  orgId?: string;
  /** The signed-in user the link was handed to — the link is a bearer token, so this is who it
   * was issued to, not proof of who opened it. Stamped from the request context at mint time. */
  uid?: string;
  audit?: FileLinkAudit;
}

/** Mints a same-origin `/files/<jwt>` path in place of a raw presigned S3 URL. The token carries
 * everything GET /files/resolve needs to mint the real (short-lived) presigned GET just before
 * ilovelawyer-app's Route Handler streams it — the S3 host, bucket and signature never reach the
 * browser this way. */
export function getProxyFileUrl(
  key: string,
  opts: { filename?: string; disposition?: "attachment" | "inline"; orgId?: string; audit?: FileLinkAudit; expiresIn?: number } = {},
): string {
  const context = getRequestContext();
  const payload: FileTokenPayload = {
    s3Key: key,
    filename: opts.filename,
    disposition: opts.disposition ?? "attachment",
    orgId: opts.orgId ?? context?.organizationId() ?? undefined,
    uid: context?.userId() ?? undefined,
    audit: opts.audit,
  };
  const token = jwt.sign(payload, FILE_TOKEN_SECRET, { expiresIn: opts.expiresIn ?? FILE_TOKEN_EXPIRY_SECONDS });
  return `/files/${token}`;
}

const STABLE_PROXY_WINDOW_SECONDS = 3600;

/** Like getProxyFileUrl (inline), but the token is issued at the start of the current hour and
 * lives two, so the same file yields the same URL for a whole hour and every URL handed out is
 * still valid for at least an hour. Used for avatars: /me is refetched often, and a URL that
 * changed on every response would make the browser re-download the image each time. */
export function getStableProxyFileUrl(key: string): string {
  const windowStart = Math.floor(Date.now() / 1000 / STABLE_PROXY_WINDOW_SECONDS) * STABLE_PROXY_WINDOW_SECONDS;
  const payload: FileTokenPayload & { iat: number } = { s3Key: key, disposition: "inline", iat: windowStart };
  const token = jwt.sign(payload, FILE_TOKEN_SECRET, { expiresIn: STABLE_PROXY_WINDOW_SECONDS * 2 });
  return `/files/${token}`;
}

/** Opens an object as a stream, for callers that pass a file along without holding it in memory
 * (the data export). `contentLength` is S3's size for the object, when it reports one. */
export async function getObjectStream(key: string): Promise<{ body: Readable; contentLength?: number }> {
  const res = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
  return { body: res.Body as Readable, contentLength: res.ContentLength };
}

/** Range-aware stream for originals that require fresh browser authorization on every read. */
export async function getOriginalStream(key: string, range?: string, versionId?: string) {
  const object = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key, Range: range, VersionId: versionId }));
  return { body: object.Body as Readable, length: object.ContentLength, range: object.ContentRange };
}

export async function headOriginal(key: string, versionId?: string) {
  const object = await client.send(new HeadObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key, VersionId: versionId }));
  return { versionId: object.VersionId, length: object.ContentLength };
}

/** Streams an object to a temp file — document extraction reads uploads (any size) this way
 * instead of getObjectBuffer, which holds every chunk plus the joined copy (about 2x the file) at
 * once. Call `cleanup` when done; it never throws. */
export async function downloadObjectToTempFile(key: string): Promise<{ path: string; bytes: number; cleanup: () => Promise<void> }> {
  const res = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
  const dir = await mkdtemp(join(tmpdir(), "doc-extract-"));
  const path = join(dir, "object");
  const cleanup = () => rm(dir, { recursive: true, force: true }).catch(() => {});
  try {
    await pipeline(res.Body as Readable, createWriteStream(path));
    const { size } = await stat(path);
    return { path, bytes: size, cleanup };
  } catch (err) {
    await cleanup();
    throw err;
  }
}

/** The first `bytes` bytes of an object (a ranged read), for checking what a file really is
 * without downloading it. */
export async function getObjectHead(key: string, bytes: number): Promise<Buffer> {
  const res = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key, Range: `bytes=0-${bytes - 1}` }));
  const chunks: Buffer[] = [];
  for await (const chunk of res.Body as Readable) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

/** Downloads an object's full contents into memory — used by the text preview to read an
 * uploaded Case Document's bytes back out of S3. Extraction uses downloadObjectToTempFile. */
/** Starts an S3 multipart upload for a large file and returns its upload id. The browser then
 * PUTs each part to a presigned URL (getPresignedPartUrl) and the API completes it. */
export async function createMultipartUpload(key: string, contentType: string): Promise<string> {
  const res = await client.send(new CreateMultipartUploadCommand({ Bucket: AWS_S3_BUCKET, Key: key, ContentType: contentType }));
  if (!res.UploadId) throw new Error("S3 returned no multipart upload id");
  return res.UploadId;
}

/** A presigned PUT for one part, with its exact size signed in, so a part of another size is
 * refused by S3 just as a single upload of another size is. */
export async function getPresignedPartUrl(key: string, uploadId: string, partNumber: number, contentLength: number, expiresIn: number): Promise<string> {
  const command = new UploadPartCommand({ Bucket: AWS_S3_BUCKET, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: contentLength });
  return getSignedUrl(client, command, { expiresIn, signableHeaders: new Set(["content-length"]) });
}

/** Upload ids whose first complete already failed under MULTIPART_FAIL_COMPLETE_ONCE. */
const injectedCompleteFailures = new Set<string>();
if (MULTIPART_FAIL_COMPLETE_ONCE) logger.warn("MULTIPART_FAIL_COMPLETE_ONCE is on: each upload's first multipart complete fails with an injected SlowDown");

export async function completeMultipartUpload(key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  if (MULTIPART_FAIL_COMPLETE_ONCE && !injectedCompleteFailures.has(uploadId)) {
    injectedCompleteFailures.add(uploadId);
    throw Object.assign(new Error("Please reduce your request rate. (injected by MULTIPART_FAIL_COMPLETE_ONCE)"), {
      name: "SlowDown",
      $metadata: { httpStatusCode: 503 },
      $retryable: { throttling: true },
    });
  }
  await client.send(new CompleteMultipartUploadCommand({
    Bucket: AWS_S3_BUCKET,
    Key: key,
    UploadId: uploadId,
    MultipartUpload: { Parts: [...parts].sort((a, b) => a.partNumber - b.partNumber).map((p) => ({ PartNumber: p.partNumber, ETag: p.etag })) },
  }));
}

/** One part S3 holds for an unfinished multipart upload. */
export interface UploadedPart {
  partNumber: number;
  etag: string;
  size: number | null;
}

/** Every part S3 holds for an unfinished multipart upload (S3 ListParts, all pages). The
 * fallback for a browser that couldn't read a part's ETag response header: the bucket's CORS
 * rule doesn't expose it (issue #845). */
export async function listMultipartParts(key: string, uploadId: string): Promise<UploadedPart[]> {
  const parts: UploadedPart[] = [];
  let marker: string | undefined;
  // S3 returns at most 1,000 parts a page and an upload has at most 10,000; the bound only stops a
  // marker that never advances from looping forever.
  for (let page = 0; page < 20; page++) {
    const res = await client.send(new ListPartsCommand({ Bucket: AWS_S3_BUCKET, Key: key, UploadId: uploadId, PartNumberMarker: marker }));
    for (const p of res.Parts ?? []) {
      if (p.PartNumber && p.ETag) parts.push({ partNumber: p.PartNumber, etag: p.ETag, size: p.Size ?? null });
    }
    const next = res.NextPartNumberMarker;
    if (!res.IsTruncated || !next || next === marker) return parts;
    marker = next;
  }
  throw new Error("S3 ListParts did not finish paging");
}

/** Drops an unfinished multipart upload's parts. Best-effort: an upload already completed or
 * aborted is fine. */
export async function abortMultipartUpload(key: string, uploadId: string): Promise<void> {
  await client.send(new AbortMultipartUploadCommand({ Bucket: AWS_S3_BUCKET, Key: key, UploadId: uploadId }));
}

/** The object's size in bytes (S3 HeadObject), or null when S3 doesn't say. */
export async function getObjectSize(key: string): Promise<number | null> {
  const res = await client.send(new HeadObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
  return res.ContentLength ?? null;
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const res = await client.send(new GetObjectCommand({ Bucket: AWS_S3_BUCKET, Key: key }));
  const stream = res.Body as Readable;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** The message to log when the bucket really lives in a different region than AWS_S3_REGION, or
 * null when they agree (or the real region is unknown). Pure, so it is testable without AWS. */
export function bucketRegionWarning(actualRegion: string | undefined, configuredRegion: string): string | null {
  if (!actualRegion || actualRegion === configuredRegion) return null;
  return (
    `S3 bucket ${AWS_S3_BUCKET} is in ${actualRegion} but AWS_S3_REGION is ${configuredRegion}. ` +
    `Presigned URLs and Textract will fail, and documents are stored outside the configured region.`
  );
}

/** Startup check: asks S3 where the document bucket actually is and warns if that is not
 * AWS_S3_REGION. Never throws or blocks boot — a failed check only logs. */
export async function verifyDocumentBucketRegion(): Promise<void> {
  if (!AWS_S3_BUCKET) return;
  try {
    let actual: string | undefined;
    try {
      actual = (await client.send(new HeadBucketCommand({ Bucket: AWS_S3_BUCKET }))).BucketRegion;
    } catch (err) {
      // Asking the wrong region fails, but S3 names the right one in a response header.
      const headers = (err as { $response?: { headers?: Record<string, string> } }).$response?.headers;
      actual = headers?.["x-amz-bucket-region"];
      if (!actual) throw err;
    }
    const warning = bucketRegionWarning(actual, AWS_S3_REGION);
    if (warning) logger.warn(warning);
  } catch (err) {
    logger.warn("Could not verify the document bucket's region", { err });
  }
}
