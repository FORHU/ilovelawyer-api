// src/lib/video-progress-relay.ts
// Live video progress ("document:video-progress") when the video worker runs on its own instance
// (VIDEO_WORKER_SEPARATE, src/video-worker.ts). The worker has no socket.io server and no browser
// connects to it, so it sends each event through Postgres (NOTIFY on VIDEO_PROGRESS_CHANNEL), the
// one thing it already shares with the API, and every API instance LISTENs and pushes the event to
// the uploader's open connections. Best-effort like every socket push: VideoAnalysisJob in the
// database stays the source of truth, so a lost event only means the client sees it on reload.
import { Client, type Notification } from "pg";
import prisma from "./prisma";
import { emitToUser } from "./socket";
import { DATABASE_URL } from "../config";
import logger from "../utils/logger";

export const VIDEO_PROGRESS_CHANNEL = "video_progress";
export const VIDEO_PROGRESS_EVENT = "document:video-progress";
/** Postgres refuses a NOTIFY payload of 8000 bytes or more. */
export const NOTIFY_MAX_BYTES = 7900;

let mode: "socket" | "notify" = "socket";

/** Called by the video worker before it starts: from then on progress goes through Postgres. */
export function relayVideoProgressThroughDatabase(): void {
  mode = "notify";
}

/** What the worker sends: the user and the event. A segment's timeline can be long, so an event
 * past Postgres's limit goes without it (the client reads the timeline from the job on reload). */
export function notifyPayload(userId: string, payload: Record<string, unknown>): string {
  const full = JSON.stringify({ userId, payload });
  if (Buffer.byteLength(full) <= NOTIFY_MAX_BYTES) return full;
  const segment = payload.segment as Record<string, unknown> | undefined;
  const slim = segment ? { ...payload, segment: { ...segment, timeline: "" } } : payload;
  const trimmed = JSON.stringify({ userId, payload: slim });
  if (Buffer.byteLength(trimmed) <= NOTIFY_MAX_BYTES) return trimmed;
  const { segment: _drop, ...rest } = payload;
  return JSON.stringify({ userId, payload: rest });
}

/** Sends one progress event to the uploader: straight to their sockets in the API, through
 * Postgres from the video worker. Never throws. */
export function emitVideoProgress(userId: string, payload: Record<string, unknown>): void {
  if (mode === "socket") {
    emitToUser(userId, VIDEO_PROGRESS_EVENT, payload);
    return;
  }
  const body = notifyPayload(userId, payload);
  prisma.$executeRaw`SELECT pg_notify(${VIDEO_PROGRESS_CHANNEL}, ${body})`.catch((err: unknown) => {
    logger.warn("Video progress: NOTIFY failed", { err, userId });
  });
}

/** Turns one NOTIFY into a push. Exported for the spec. */
export function handleNotification(msg: Pick<Notification, "channel" | "payload">, emit = emitToUser): void {
  if (msg.channel !== VIDEO_PROGRESS_CHANNEL || !msg.payload) return;
  try {
    const { userId, payload } = JSON.parse(msg.payload) as { userId?: unknown; payload?: unknown };
    if (typeof userId !== "string" || !payload || typeof payload !== "object") return;
    emit(userId, VIDEO_PROGRESS_EVENT, payload);
  } catch (err) {
    logger.warn("Video progress: unreadable notification", { err });
  }
}

const RECONNECT_MS = [1000, 5000, 15000, 30000];

/** DATABASE_URL as Prisma reads it, for pg: pg takes sslmode=require to mean verify the server's
 * certificate, which Prisma (and libpq) don't, so ask pg for libpq's meaning of sslmode. */
export function listenConnectionString(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.has("sslmode") && !u.searchParams.has("uselibpqcompat")) u.searchParams.set("uselibpqcompat", "true");
    return u.toString();
  } catch {
    return url;
  }
}

/** In the API, with VIDEO_WORKER_SEPARATE: holds one LISTEN connection to Postgres for the
 * worker's events, and opens it again whenever it drops. */
export function listenForVideoProgress(connect: () => Client = () => new Client({ connectionString: listenConnectionString(DATABASE_URL) })): () => Promise<void> {
  let client: Client | null = null;
  let stopped = false;
  let failures = 0;
  let timer: NodeJS.Timeout | null = null;

  const retry = () => {
    if (stopped) return;
    const wait = RECONNECT_MS[Math.min(failures, RECONNECT_MS.length - 1)];
    failures += 1;
    timer = setTimeout(() => void open(), wait);
  };

  const open = async () => {
    if (stopped) return;
    const c = connect();
    client = c;
    c.on("notification", (msg) => handleNotification(msg));
    c.on("error", (err) => {
      logger.warn("Video progress: LISTEN connection failed", { err });
      void c.end().catch(() => {});
      if (client === c) {
        client = null;
        retry();
      }
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${VIDEO_PROGRESS_CHANNEL}`);
      failures = 0;
      logger.info("Video progress: listening for the video worker's events");
    } catch (err) {
      logger.warn("Video progress: could not LISTEN", { err });
      void c.end().catch(() => {});
      if (client === c) {
        client = null;
        retry();
      }
    }
  };

  void open();
  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    const c = client;
    client = null;
    if (c) await c.end().catch(() => {});
  };
}
