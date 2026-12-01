/**
 * Which database a script is about to write to, for the guard in scripts/withdraw-open-quotations.ts.
 * Only the host and the database name are ever read out of the URL: never the user or the password.
 */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "0.0.0.0"]);

export interface DatabaseTarget {
  /** The host, or "unknown" when the URL is missing or cannot be read. */
  host: string;
  /** The database name, or "unknown". */
  name: string;
  /** True only for a host that is clearly this machine. Unknown is not local. */
  local: boolean;
}

export function databaseTarget(url: string | undefined): DatabaseTarget {
  if (!url) return { host: "unknown", name: "unknown", local: false };
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    return { host: host || "unknown", name: decodeURIComponent(parsed.pathname.replace(/^\//, "")) || "unknown", local: LOCAL_HOSTS.has(host) };
  } catch {
    return { host: "unknown", name: "unknown", local: false };
  }
}
