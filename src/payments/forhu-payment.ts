import crypto from "crypto";
import Stripe from "stripe";
import { FORHU_PAYMENT_API_KEY, FORHU_PAYMENT_CALLBACK_SECRET, FORHU_PAYMENT_URL, OWN_STRIPE_ACCOUNT_SITES } from "../config";
import HttpError from "../utils/http-error";

/**
 * forhu-payment, FORHU's shared payment service, and ilovelawyer's only way to Stripe. It holds every
 * site's Stripe account (keys and webhook secrets); this API holds none, only its forhu-payment key
 * and callback secret. Requests use Stripe's own parameters and answers are Stripe's own objects, so
 * the providers keep Stripe's params; each call names which Stripe account to use (the tenant), and
 * Stripe's events come back signed to /api/webhooks/forhu-payment.
 */

/** A Stripe account in forhu-payment, named by site. "uk" is today's shared account. */
export type StripeTenant = "uk" | "kr" | "ph";
const STRIPE_TENANTS: readonly StripeTenant[] = ["uk", "kr", "ph"];
export const SHARED_STRIPE_TENANT: StripeTenant = "uk";

function isStripeTenant(value: string): value is StripeTenant {
  return (STRIPE_TENANTS as readonly string[]).includes(value);
}

/** The rollout setting, read at call time. A plain object so tests can change it (the repo's monkeypatch idiom). */
export const forhuPaymentRouting: { ownSites: readonly string[] } = {
  ownSites: OWN_STRIPE_ACCOUNT_SITES,
};

/**
 * Which Stripe account a call runs on. An object that already exists stays where it was made (its
 * row's `stripeTenant`), because a Stripe id only works on the account that issued it. A new object
 * goes to its site's own account once the site is in OWN_STRIPE_ACCOUNT_SITES, and to the shared
 * account ("uk") until then.
 *
 * `siteCode` is the user's or organization's Tenant.code ("KR"); null for a lawyer with no site yet.
 */
export function tenantFor(
  siteCode: string | null | undefined,
  stored?: string | null,
  { ownSites }: { ownSites: readonly string[] } = forhuPaymentRouting,
): StripeTenant {
  if (stored) {
    if (!isStripeTenant(stored)) throw new HttpError(`Unknown Stripe account "${stored}" on a payment record`, 500, "UNKNOWN_STRIPE_TENANT");
    return stored;
  }
  const site = (siteCode ?? "").trim().toLowerCase();
  return isStripeTenant(site) && ownSites.includes(site) ? site : SHARED_STRIPE_TENANT;
}

/**
 * forhu-payment refused a call for its own reason (a missing or unknown tenant, a currency the
 * account doesn't take, a bad key), as opposed to Stripe refusing it. Shown to our callers as a 502:
 * it is a setup problem on our side, not something the user can fix. `retryable: false` means nothing
 * reached Stripe.
 */
export class ForhuPaymentError extends HttpError {
  constructor(
    message: string,
    readonly upstreamStatus: number,
    readonly forhuCode: string,
    readonly retryable: boolean,
  ) {
    super(message, 502, "PAYMENT_PROVIDER_ERROR", { provider_code: forhuCode });
  }
}

/** Where and how calls go. A plain object so tests can swap single fields (the repo's monkeypatch idiom). */
export const forhuPaymentTransport = {
  baseUrl: FORHU_PAYMENT_URL,
  apiKey: FORHU_PAYMENT_API_KEY,
  /** Checks the events forhu-payment POSTs to /api/webhooks/forhu-payment. */
  callbackSecret: FORHU_PAYMENT_CALLBACK_SECRET,
  timeoutMs: 20_000,
  fetch: (url: string, init: RequestInit): Promise<Response> => fetch(url, init),
};

export interface ForhuCallOptions {
  tenant: StripeTenant;
  body?: Record<string, unknown>;
  /** For GETs: Stripe's query params, e.g. { expand: ["subscription"] }. */
  query?: Record<string, string | string[]>;
  idempotencyKey?: string;
  /** A connected account to act on (Connect), sent as Stripe-Account: a wallet's payout. */
  stripeAccount?: string;
}

function queryString(query: ForhuCallOptions["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) value.forEach((v) => params.append(`${key}[]`, v));
    else params.append(key, value);
  }
  const s = params.toString();
  return s ? `?${s}` : "";
}

/**
 * Calls forhu-payment's /v1 API on one tenant and returns Stripe's object. Failures are thrown in the
 * shape the providers already handle:
 * - Stripe refused it: the matching Stripe error class (StripeCardError, StripeInvalidRequestError,
 *   ...) with Stripe's code, decline_code and param, so existing catch blocks keep working.
 * - forhu-payment refused it itself: ForhuPaymentError.
 * - No answer (timeout, connection drop): StripeConnectionError, so callers treat it as "may have
 *   gone through" and wait for the webhook, as they do for Stripe.
 */
export async function forhu<T>(method: "GET" | "POST" | "DELETE", path: string, opts: ForhuCallOptions): Promise<T> {
  const { baseUrl, apiKey, timeoutMs } = forhuPaymentTransport;
  if (!baseUrl || !apiKey) {
    throw new HttpError("forhu-payment isn't configured on this server (FORHU_PAYMENT_URL, FORHU_PAYMENT_API_KEY)", 500, "FORHU_PAYMENT_NOT_CONFIGURED");
  }

  let res: Response;
  try {
    res = await forhuPaymentTransport.fetch(`${baseUrl}/v1${path}${method === "GET" ? queryString(opts.query) : ""}`, {
      method,
      headers: {
        authorization: `Bearer ${apiKey}`,
        "forhu-tenant": opts.tenant,
        ...(opts.body ? { "content-type": "application/json" } : {}),
        ...(opts.idempotencyKey ? { "idempotency-key": opts.idempotencyKey } : {}),
        ...(opts.stripeAccount ? { "stripe-account": opts.stripeAccount } : {}),
      },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Stripe.errors.StripeConnectionError({
      message: `forhu-payment didn't answer: ${err instanceof Error ? err.message : String(err)}`,
      type: "api_error",
    } as any);
  }

  const json: any = await res.json().catch(() => ({}));
  if (res.ok) return json as T;

  const e = json?.error ?? {};
  if (e.code === "STRIPE_ERROR") {
    throw Stripe.errors.StripeError.generate({
      statusCode: res.status,
      type: e.type,
      message: e.message,
      code: e.stripe_code,
      decline_code: e.decline_code,
      param: e.param,
      requestId: e.request_id,
      // A declined charge's PaymentIntent, as Stripe's own card error carries it.
      ...(e.payment_intent_id ? { payment_intent: { id: e.payment_intent_id, object: "payment_intent" } } : {}),
    } as any);
  }
  throw new ForhuPaymentError(e.message ?? `forhu-payment answered ${res.status}`, res.status, e.code ?? "FORHU_ERROR", res.status >= 500);
}

/**
 * Whether a call that threw definitely did nothing: Stripe refused or never processed it, or
 * forhu-payment refused it before it reached Stripe. Anything else (a timeout, a connection drop, a
 * 5xx) may have gone through, so the caller must wait for the webhook rather than record a failure.
 */
export function stripeRefused(err: unknown): boolean {
  if (err instanceof ForhuPaymentError) return !err.retryable;
  return (
    err instanceof Stripe.errors.StripeInvalidRequestError ||
    err instanceof Stripe.errors.StripeCardError ||
    err instanceof Stripe.errors.StripeAuthenticationError ||
    err instanceof Stripe.errors.StripePermissionError ||
    err instanceof Stripe.errors.StripeRateLimitError
  );
}

const ME_CACHE_MS = 5 * 60 * 1000;
let meCache: { at: number; keys: Map<string, string> } | null = null;

/**
 * The publishable key of a tenant's Stripe account, for the app to open Stripe.js on a checkout made
 * there. A session made on one account won't open with another account's key, so this is the key to
 * return with any client_secret made through forhu-payment. Read from forhu-payment's /v1/me and
 * cached for five minutes.
 */
export async function publishableKeyFor(tenant: StripeTenant): Promise<string> {
  if (!meCache || Date.now() - meCache.at > ME_CACHE_MS) {
    const me = await forhu<{ tenants: { code: string; stripe_publishable_key: string | null }[] }>("GET", "/me", { tenant });
    meCache = { at: Date.now(), keys: new Map(me.tenants.filter((t) => t.stripe_publishable_key).map((t) => [t.code, t.stripe_publishable_key!])) };
  }
  const key = meCache.keys.get(tenant);
  if (!key) throw new HttpError(`forhu-payment has no publishable key for Stripe account "${tenant}"`, 500, "FORHU_PAYMENT_NOT_CONFIGURED");
  return key;
}

/** What forhu-payment POSTs to /api/webhooks/forhu-payment: Stripe's event untouched, with where it came from. */
export interface ForhuEvent {
  object: "forhu.event";
  delivery_id: string;
  project: string;
  /** The Stripe account the event happened on, as a site code ("kr"). */
  tenant: string;
  tenant_slug: string;
  mode: "test" | "live";
  /** "platform" for the account's own events; "connect" for its connected accounts' (lawyers' payout accounts). */
  source: "platform" | "connect";
  stripe_event: Stripe.Event;
}

export const FORHU_SIGNATURE_TOLERANCE_SECONDS = 300;

/**
 * Checks `Forhu-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` against the
 * project's callback secret, the same scheme as Stripe's own header. Refuses a signature older than
 * five minutes, so a captured delivery can't be replayed later.
 */
export function verifyForhuSignature(
  rawBody: string,
  header: string | undefined,
  secret: string,
  now = Math.floor(Date.now() / 1000),
): boolean {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=", 2) as [string, string]));
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1 || !/^[0-9a-f]+$/i.test(parts.v1)) return false;
  if (Math.abs(now - t) > FORHU_SIGNATURE_TOLERANCE_SECONDS) return false;
  const expected = Buffer.from(crypto.createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex"), "hex");
  const given = Buffer.from(parts.v1, "hex");
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/** Signs a body the way forhu-payment does. For tests. */
export function signForhuCallback(rawBody: string, secret: string, timestamp = Math.floor(Date.now() / 1000)): string {
  return `t=${timestamp},v1=${crypto.createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

/** For tests: forget the cached /v1/me answer. */
export function clearForhuPaymentCache(): void {
  meCache = null;
}
