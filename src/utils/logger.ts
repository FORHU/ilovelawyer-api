import winston from "winston";
import DailyRotateFile from "winston-daily-rotate-file";

const sensitiveKeys = new Set([
  "userinput", "prompt", "message", "messages", "documentcontext", "casedocumenttexts", "casedocumentmanifest",
  "casemindmapcontext", "casedamages", "text", "content", "body", "subject", "sender", "preview", "snippet",
  "payload", "config", "headers", "request", "response", "stack", "filename", "detail", "token", "password",
]);

const IDENTIFIER = /^[\w.:-]{1,80}$/;
const identifier = (v: unknown): string | number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && IDENTIFIER.test(v) ? v : undefined;

/** Where in our own code an error was thrown: the first stack frame under src/ (or dist/), as
 * "path/file.ts:line (function)". Paths and function names are code, never client content. */
function thrownAt(stack: string | undefined): string | undefined {
  const frames = (stack ?? "").split("\n").slice(1).map((l) => l.trim()).filter((l) => l.startsWith("at "));
  const ours = frames.find((f) => /[\\/](src|dist)[\\/]/.test(f) && !/node_modules/.test(f)) ?? frames[0];
  if (!ours) return undefined;
  const m = /^at (?:(.+?) \()?(?:.*[\\/](?:src|dist)[\\/])?([^()]+?):(\d+):\d+\)?$/.exec(ours);
  if (!m) return undefined;
  const fn = m[1] && /^[\w.<>$ \[\]]{1,80}$/.test(m[1]) ? ` (${m[1]})` : "";
  return `${m[2].replace(/\\/g, "/").slice(-120)}:${m[3]}${fn}`;
}

/**
 * An Error as the logs keep it: its class, codes and where it was thrown, never its message or
 * stack text, which can carry client content (a Prisma error quotes the query's values). A Prisma
 * error's code and the table, column or model it names are schema, so they are kept — "P2021 table
 * MessageProposedEdit" says a migration hasn't been applied.
 */
export function errorMetadata(value: Error): Record<string, unknown> {
  const err = value as Error & {
    status?: number;
    statusCode?: number;
    code?: unknown;
    errorCode?: unknown;
    response?: { status?: number };
    meta?: Record<string, unknown>;
    cause?: unknown;
  };
  const meta = err.meta && typeof err.meta === "object" ? err.meta : undefined;
  const out: Record<string, unknown> = {
    type: "error",
    name: identifier(err.name) ?? identifier(err.constructor?.name),
    code: identifier(err.code) ?? identifier(err.errorCode),
    status: err.response?.status ?? err.status ?? err.statusCode,
    table: identifier(meta?.table),
    column: identifier(meta?.column),
    model: identifier(meta?.modelName),
    at: thrownAt(err.stack),
  };
  if (err.cause instanceof Error) out.cause = { name: identifier(err.cause.name), code: identifier((err.cause as { code?: unknown }).code) };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

function sanitize(value: unknown, seen = new WeakSet<object>()): unknown {
  if (!value || typeof value !== "object") return value;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) return errorMetadata(value);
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
