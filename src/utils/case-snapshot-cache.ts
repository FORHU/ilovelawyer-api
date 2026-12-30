import { createHash } from "crypto";
import type { NextFunction, Request, Response } from "express";
import { redis } from "../lib/redis";

/**
 * A short-lived Redis copy of the Terminal's case snapshot (Legal Terminal plan, change 12). The
 * snapshot runs about 29 queries and the Terminal asks for it on open, on a poll and after every
 * AI job, mostly to find nothing changed.
 *
 * A cached copy is keyed by two counters, so it is never served after a change it could miss:
 * - the case's counter, bumped when an AI job on the case starts, moves a step or ends, when one
 *   of its documents finishes processing, and on any write under /my-cases/<caseId>;
 * - the viewer's counter, bumped on any write the viewer makes anywhere, before the response is
 *   sent, so the refetch that follows their own edit always rebuilds.
 * A change made by someone else outside those paths shows within TTL_SECONDS. Without Redis
 * nothing is cached and every read builds the snapshot as before.
 */
const TTL_SECONDS = 60;
const KEY_VERSION = "v1";

const caseCounter = (caseId: string) => `snapshot:case-ver:${caseId}`;
const userCounter = (userId: string) => `snapshot:user-ver:${userId}`;
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const CASE_PATH = /\/my-cases\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

export async function bumpCaseSnapshot(caseId: string): Promise<void> {
  await redis.incr(caseCounter(caseId));
}

/** Bumps the case's counter without waiting. Call it before a socket push that makes the Terminal
 * refetch: lib/redis sends commands over one connection in order, so the refetch's read of the
 * counter always comes after this bump. Never throws. */
export function bumpCaseSnapshotSoon(caseId: string | null | undefined): void {
  if (caseId) void bumpCaseSnapshot(caseId).catch(() => undefined);
}

async function stamp(caseId: string, userId: string): Promise<string> {
  const [caseVer, userVer] = await Promise.all([
    redis.get<number>(caseCounter(caseId)),
    redis.get<number>(userCounter(userId)),
  ]);
  return `${caseVer ?? 0}.${userVer ?? 0}`;
}

function actorHash(scope: unknown): string {
  return createHash("sha1").update(JSON.stringify(scope ?? null)).digest("hex").slice(0, 16);
}

/**
 * The cached value for this case, viewer and scope, or `build()`'s, stored as JSON (so dates come
 * back as strings, as they would over HTTP). `skipCache` on the built value leaves it uncached.
 */
export async function cachedForViewer<T>(
  kind: string,
  caseId: string,
  userId: string,
  scope: unknown,
  build: () => Promise<T>,
  skipCache: (value: T) => boolean = () => false,
): Promise<T> {
  const key = `snapshot:${KEY_VERSION}:${kind}:${caseId}:${userId}:${actorHash(scope)}:${await stamp(caseId, userId)}`;
  const hit = await redis.get<T>(key);
  if (hit !== null) return hit;
  const value = JSON.parse(JSON.stringify(await build())) as T;
  if (!skipCache(value)) void redis.set(key, value, TTL_SECONDS);
  return value;
}

/**
 * Bumps the viewer's counter (and the case's, for a /my-cases/<caseId> path) on every successful
 * write, as the response ends. The bump is sent before the response's last bytes, and lib/redis
 * keeps one connection in order, so a client that refetches on the response never gets a copy
 * from before its own change. Mounted ahead of the routers; req.user is set by the time it ends.
 */
export function snapshotWriteMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!WRITE_METHODS.has(req.method)) return next();
  const end = res.end.bind(res) as (...args: unknown[]) => Response;
  (res as unknown as { end: (...args: unknown[]) => Response }).end = (...args: unknown[]) => {
    const userId = (req as Request & { user?: { userId?: string } }).user?.userId;
    if (res.statusCode < 400 && userId) {
      void redis.incr(userCounter(userId)).catch(() => undefined);
      const caseId = CASE_PATH.exec(req.originalUrl)?.[1];
      if (caseId) bumpCaseSnapshotSoon(caseId);
    }
    return end(...args);
  };
  next();
}
