import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

const sensitiveKeys = new Set([
  "userinput", "prompt", "message", "messages", "documentcontext", "casedocumenttexts", "casedocumentmanifest",
  "casemindmapcontext", "casedamages", "text", "content", "body", "subject", "sender", "preview", "snippet",
  "payload", "config", "headers", "request", "response", "stack", "filename", "detail", "token", "password",
]);

function sanitize(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    const err = value as Error & { status?: number; response?: { status?: number } };
    return { type: "error", status: err.response?.status ?? err.status };
  }
  if (seen.has(value)) return "[circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => sanitize(item, seen));
  return Object.fromEntries(Object.entries(value).filter(([key]) => !sensitiveKeys.has(key.toLowerCase().replace(/[_-]/g, "")))
    .map(([key, val]) => [key, key === "err" && typeof val === "string" ? "[redacted]" : sanitize(val, seen)]));
}

/** The top-level Winston message is the event label; nested messages may contain client content. */
export const metadataOnly = winston.format(info => {
  const clean = sanitize(info) as Record<string, unknown>;
  return { ...clean, level: info.level, message: typeof info.message === "string" ? info.message : "Application event",
    [Symbol.for("level")]: info.level };
});

export function retentionDays(value = process.env.LOG_RETENTION_DAYS): number {
  const days = Number(value ?? 14);
  if (!Number.isInteger(days) || days < 1 || days > 14) throw new Error("LOG_RETENTION_DAYS must be between 1 and 14");
  return days;
}

const rotation = { datePattern: "YYYY-MM-DD", utc: true, maxSize: "10m", maxFiles: `${retentionDays()}d` };
const logger = winston.createLogger({
  level: "info",
  format: winston.format.combine(metadataOnly(), winston.format.timestamp(), winston.format.json()),
  transports: [new winston.transports.Console(),
    new DailyRotateFile({ ...rotation, filename: "error-%DATE%.log", level: "error" }),
    new DailyRotateFile({ ...rotation, filename: "combined-%DATE%.log" })],
});

export default logger;
