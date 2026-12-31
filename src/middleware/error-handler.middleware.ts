import { NextFunction, Request, Response } from "express";
import { MulterError } from "multer";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

/** The request a failure belongs to, as the route it matched ("/api/chat/consultations/:id/messages")
 * or, where none matched, its path with ids taken out. Never the query string. */
export function requestRoute(req: Request): { method: string; route: string } {
  const matched = req.route?.path && typeof req.route.path === "string" ? `${req.baseUrl ?? ""}${req.route.path}` : null;
  const path = (req.originalUrl ?? req.url ?? "").split("?")[0];
  const route =
    matched ??
    path
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ":id")
      .replace(/\/c[a-z0-9]{20,}(?=\/|$)/g, "/:id")
      .replace(/\/\d+(?=\/|$)/g, "/:n");
  return { method: req.method, route: route.slice(0, 200) };
}

function isEntityTooLarge(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { status?: number; type?: string };
  return e.status === 413 || e.type === "entity.too.large";
}

export default function errorHandler(err: unknown, req: Request, res: Response, next: NextFunction) {
  // A streaming response (e.g. chat) may already have sent headers/content before failing
  // partway through; calling res.json()/res.status() at that point throws ERR_HTTP_HEADERS_SENT
  // and masks the original error. Still log it, but delegate to Express's default handler
  // (which just closes the connection) instead of trying to write a second response.
  if (res.headersSent) {
    logger.error("Request failed", { err, ...requestRoute(req), streaming: true });
    return next(new Error("Response stream failed"));
  }

  if (err instanceof HttpError) {
    // 4xx are expected refusals; a 5xx HttpError is a real failure (bad AI reply, unreadable
    // data) and was otherwise invisible in the logs.
    if (err.statusCode >= 500) logger.error("Request failed", { status: err.statusCode, code: err.code, ...requestRoute(req) });
    if (err.headers) res.set(err.headers);
    return res.status(err.statusCode).json({ message: err.message, ...(err.code ? { code: err.code } : {}), ...(err.details ?? {}) });
  }

  // Multer throws its own error type (not an HttpError) when it rejects an upload
  // (e.g. LIMIT_FILE_SIZE) — without this, a too-large recording gets reported
  // to the user as an opaque "Internal server error" instead of the real reason.
  if (err instanceof MulterError) {
    const statusCode = err.code === "LIMIT_FILE_SIZE" ? 413 : 400;
    return res.status(statusCode).json({ message: err.message });
  }

  // express.json() rejects oversized bodies as http-errors 413 (not HttpError / MulterError).
  if (isEntityTooLarge(err)) {
    return res.status(413).json({ message: "Request body too large" });
  }

  logger.error("Request failed", { err, ...requestRoute(req) });
  return res.status(500).json({ message: "Internal server error" });
}
