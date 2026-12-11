import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/** Header ilovelawyer-graphify signs its callbacks with: `t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">`.
 * The same scheme as graphify's src/utils/hmac.ts; keep the two in step. */
export const GRAPHIFY_SIGNATURE_HEADER = "x-graphify-signature";
/** How old a signed callback may be before it is refused (replay protection). */
export const GRAPHIFY_SIGNATURE_TOLERANCE_SECONDS = 300;

function hmacHex(secret: string, timestamp: number, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
}

/** For tests and tooling: the header value graphify would send. */
export function signGraphifyBody(body: string, secret: string, nowSeconds = Math.floor(Date.now() / 1000)): string {
  return `t=${nowSeconds},v1=${hmacHex(secret, nowSeconds, body)}`;
}

/** True only for a well-formed header whose signature matches the raw body and whose timestamp is within tolerance. */
export function verifyGraphifySignature(
  body: string,
  header: string | undefined,
  secret: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): boolean {
  if (!secret || !header) return false;
  const parts = new Map(
    header.split(",").map((part) => {
      const i = part.indexOf("=");
      return i < 0 ? [part.trim(), ""] : [part.slice(0, i).trim(), part.slice(i + 1).trim()];
    }),
  );
  const timestamp = Number(parts.get("t"));
  const signature = parts.get("v1");
  if (!Number.isInteger(timestamp) || !signature || !/^[0-9a-f]{64}$/.test(signature)) return false;
  if (Math.abs(nowSeconds - timestamp) > GRAPHIFY_SIGNATURE_TOLERANCE_SECONDS) return false;
  return timingSafeEqual(Buffer.from(hmacHex(secret, timestamp, body), "hex"), Buffer.from(signature, "hex"));
}

/** Constant-time key check (digests, so different lengths don't leak through timing). Never matches an empty expected key. */
export function graphifyKeyMatches(given: string | undefined, expected: string): boolean {
  if (!expected || !given) return false;
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(given), digest(expected));
}
