import { Server as IOServer, Socket } from "socket.io";
import type { Server as HTTPServer } from "http";
import jwt from "jsonwebtoken";
import { ACCESS_TOKEN_SECRET, CLIENT_URL } from "../config";
import CaseAccess from "../utils/case-access";
import LawyerAddendumSvc from "../services/lawyer-addendum.service";
import logger from "../utils/logger";
import { registerDictationHandlers } from "../sockets/client-dictation.socket";

let io: IOServer | null = null;

/** Live Case Document extraction events pushed by DocumentExtractionSvc. `Document.ragStatus` in
 * the database stays the source of truth — these only let a connected client skip polling. */
export type DocumentSocketEvent = "document:started" | "document:ready" | "document:failed" | "document:retrying";

export interface DocumentSocketPayload {
  documentId: string;
  caseId: string | null;
  consultationId: string | null;
  ragStatus: "PENDING" | "READY" | "FAILED";
  /** READY only. */
  pageCount?: number | null;
  /** READY only — the AI-assigned category, if categorization finished. */
  category?: string | null;
  /** READY only — the folder the document is in, after the AI filed it by category (FolderSvc). */
  folderId?: string | null;
}

/** "document:video-progress" (VideoAnalysisSvc), pushed to the video's uploader as its analysis by
 * gpt-6.3-astra moves: each finished segment (with its timeline), the final analysis starting, a
 * wait before a retry, a hold, and done. The document itself stays READY on its transcript
 * throughout; VideoAnalysisJob in the database holds the same state for a reload. */
export interface VideoProgressPayload {
  documentId: string;
  caseId: string | null;
  consultationId: string | null;
  /** VideoAnalysisJob.status */
  status: "PENDING" | "RUNNING" | "RETRY_WAIT" | "DEAD_LETTER" | "DONE";
  /** segments: parts arriving; final: writing the final analysis; waiting: a retry is due at
   * nextAttemptAt (or, DEAD_LETTER, waiting for a re-drive); held: see holdReason; done. */
  stage: "segments" | "final" | "waiting" | "held" | "done";
  segmentsDone: number;
  segmentCount: number;
  nextAttemptAt: string | null;
  holdReason: string | null;
  /** The segment that just finished, on a "segments" event. */
  segment?: { index: number; startSec: number; endSec: number; timeline: string };
}

/** AiGenerationLockSvc's job status events — pushed to every viewer of a case, not just
 * whoever triggered the job (unlike DocumentSocketEvent/emitToUser): the lock itself is keyed
 * on caseId+kind, not userId, since the result (Legal Issues, a narrative, a red-team scan) is
 * shared case analysis every lawyer on it reads from the same Terminal. */
export type AiJobSocketEvent = "ai-job:started" | "ai-job:progress" | "ai-job:done" | "ai-job:failed";

export interface AiJobSocketPayload {
  caseId: string;
  /** One of AI_GENERATION_KINDS (constants/ai-generation-kinds.ts) — kept as `string` here
   * rather than importing that type, so this low-level transport module doesn't need to know
   * about a domain-specific enum; callers pass a real AiGenerationKind. */
  kind: string;
  status: "IN_PROGRESS" | "DONE" | "FAILED";
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  /** AiGenerationJob.stage — null until the job reports one; ai-job:progress carries each change. */
  stage: string | null;
}

function roomForUser(userId: string): string {
  return `user:${userId}`;
}

function roomForCase(caseId: string): string {
  return `case:${caseId}`;
}

/**
 * One socket.io server for the whole app (not per-feature) — a client opens a single
 * connection and receives every push it's entitled to (today: just notification:new) on
 * whatever room its userId maps it into. Auth mirrors valid-session.middleware.ts: the same
 * short-lived access token sent as `Authorization: Bearer` on REST calls, passed here as
 * `socket.handshake.auth.token` — there's no separate socket-specific credential.
 */
export function initSocket(server: HTTPServer): IOServer {
  io = new IOServer(server, {
    cors: {
      origin: CLIENT_URL,
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  logger.info("Socket.IO: server initialized", { corsOrigins: CLIENT_URL });

  // Fires for a handshake that never reaches io.use() at all — wrong CORS origin, a malformed
  // request, or the transport itself failing. Temporary debugging aid: if a client's connection
  // attempt shows nothing anywhere else in these logs, this is the one place that would catch it.
  io.engine.on("connection_error", (err) => {
    logger.error("Socket.IO: connection_error (never reached io.use)", {
      code: err.code,
      message: err.message,
      context: err.context,
    });
  });

  io.use((socket: Socket, next) => {
    const token = socket.handshake.auth?.token;
    logger.info("Socket.IO: handshake received", {
      socketId: socket.id,
      hasToken: !!token,
      origin: socket.handshake.headers.origin,
    });
    if (!token || typeof token !== "string") {
      logger.warn("Socket.IO: rejected — no token in handshake.auth", { socketId: socket.id });
      return next(new Error("Unauthorized"));
    }

    jwt.verify(token, ACCESS_TOKEN_SECRET, (err, payload) => {
      if (err || !payload || typeof payload === "string") {
        logger.warn("Socket.IO: rejected — invalid/expired token", { socketId: socket.id, err: err?.message });
        return next(new Error("Unauthorized"));
      }
      socket.data.userId = (payload as { userId: string }).userId;
      LawyerAddendumSvc.assertAccepted(socket.data.userId).then(() => next(), () => next(new Error("Lawyer processing agreement required")));
    });
  });

  io.on("connection", (socket: Socket) => {
    const userId = socket.data.userId as string;
    logger.info("Socket.IO: connected", { socketId: socket.id, userId });
    socket.join(roomForUser(userId));
    // Case rooms this socket's client currently wants — set on case:subscribe, cleared on
    // case:unsubscribe — so a subscribe whose async access check is overtaken by an unsubscribe
    // doesn't join after the fact (see the case:subscribe handler).
    const wantedCaseIds = new Set<string>();

    socket.on("disconnect", (reason) => {
      logger.info("Socket.IO: disconnected", { socketId: socket.id, userId, reason });
    });

    // Live voice input for the client app (dictation:*), checked per start.
    registerDictationHandlers(socket, userId);

    // Case rooms are opt-in and access-checked per join (unlike the user room above, which every
    // connection gets automatically) — a socket only sees ai-job:* events for cases it explicitly
    // subscribed to, and only after the same CaseAccess check every case-scoped HTTP route uses.
    // `ack` is a socket.io acknowledgement callback (the client's 2nd emit arg) — used by
    // useCaseRoom so it can confirm the join actually succeeded before relying on push over poll.
    socket.on("case:subscribe", async (payload: unknown, ack?: (res: { ok: boolean; error?: string }) => void) => {
      logger.info("Socket.IO: case:subscribe received", { socketId: socket.id, userId, payload });
      const caseId = (payload as { caseId?: unknown })?.caseId;
      if (typeof caseId !== "string" || !caseId) {
        logger.warn("Socket.IO: case:subscribe — invalid caseId in payload", { socketId: socket.id, payload });
        return ack?.({ ok: false, error: "Invalid caseId" });
      }

      wantedCaseIds.add(caseId);
      try {
        await CaseAccess.loadAccessibleCase(caseId, userId);
      } catch (err) {
        logger.warn("case:subscribe: access denied", { err, userId, caseId });
        wantedCaseIds.delete(caseId);
        return ack?.({ ok: false, error: "Not authorized for this case" });
      }

      // The access check above is async but case:unsubscribe's leave is not, so an unsubscribe
      // sent right after this subscribe can run first — joining now would leave the socket in the
      // room after the client already left it.
      if (!wantedCaseIds.has(caseId)) {
        logger.info("Socket.IO: case:subscribe skipped, unsubscribed during access check", { socketId: socket.id, userId, caseId });
        return ack?.({ ok: false, error: "Unsubscribed" });
      }

      socket.join(roomForCase(caseId));
      logger.info("Socket.IO: case:subscribe joined", { socketId: socket.id, userId, caseId, room: roomForCase(caseId) });
      ack?.({ ok: true });
    });

    socket.on("case:unsubscribe", (payload: unknown) => {
      const caseId = (payload as { caseId?: unknown })?.caseId;
      if (typeof caseId === "string" && caseId) {
        wantedCaseIds.delete(caseId);
        socket.leave(roomForCase(caseId));
        logger.info("Socket.IO: case:unsubscribe left", { socketId: socket.id, userId, caseId });
      }
    });
  });

  return io;
}

/**
 * Best-effort push to every open connection for `userId` — the REST endpoints
 * (GET /api/notifications, /unread-count) remain the source of truth, so a dropped
 * connection or a call made before initSocket() runs (e.g. a script/test) just means the
 * client picks the change up on its next poll/refetch instead of instantly. Never throws.
 */
export function emitToUser(userId: string, event: string, payload: unknown): void {
  if (!io) {
    logger.warn("emitToUser: socket.io not initialized, skipping", { event, userId });
    return;
  }
  const room = roomForUser(userId);
  const recipients = io.sockets.adapter.rooms.get(room)?.size ?? 0;
  logger.info("Socket.IO: emitToUser", { event, userId, room, recipients });
  io.to(room).emit(event, payload);
}

/** Best-effort push to every socket currently subscribed to `caseId` (see the case:subscribe
 * handler above) — same never-throws, no-op-if-uninitialized contract as emitToUser. */
export function emitToCase(caseId: string, event: string, payload: unknown): void {
  if (!io) {
    logger.warn("emitToCase: socket.io not initialized, skipping", { event, caseId });
    return;
  }
  const room = roomForCase(caseId);
  const recipients = io.sockets.adapter.rooms.get(room)?.size ?? 0;
  logger.info("Socket.IO: emitToCase", { event, caseId, room, recipients });
  io.to(room).emit(event, payload);
}

/** Takes every open connection of `userId` out of `caseId`'s room — for when they lose access to
 * the case (a share taken back). Joining is access-checked only once, at case:subscribe, so
 * without this a socket already in the room would keep receiving the case's live events. A
 * reconnect re-subscribes through that same check, which then refuses. Same never-throws,
 * no-op-if-uninitialized contract as emitToUser. */
export function removeUserFromCase(userId: string, caseId: string): void {
  if (!io) {
    logger.warn("removeUserFromCase: socket.io not initialized, skipping", { userId, caseId });
    return;
  }
  io.in(roomForUser(userId)).socketsLeave(roomForCase(caseId));
  logger.info("Socket.IO: removeUserFromCase", { userId, caseId, room: roomForCase(caseId) });
}
