import { GoogleAuth } from "google-auth-library";
import { FIREBASE_SERVICE_ACCOUNT_BASE64 } from "../config";
import logger from "../utils/logger";

/** One FCM HTTP v1 message (https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages):
 * to one device token, or to a topic the app subscribes to (PushSvc.toTopic). */
export interface FcmMessage {
  token?: string;
  topic?: string;
  notification?: { title: string; body: string };
  /** FCM only carries string values here. */
  data?: Record<string, string>;
  android?: {
    priority?: "NORMAL" | "HIGH";
    notification?: { channel_id?: string; tag?: string };
  };
}

/** `unregistered`: the token will never work again (app removed, token rotated, or a token of
 * another Firebase project), so its device row should go. Any other failure may be passing. */
export type FcmResult = { ok: true } | { ok: false; unregistered: boolean; code: string };

interface Credentials {
  project_id: string;
  client_email: string;
  private_key: string;
}

let sender: { projectId: string; auth: GoogleAuth } | null | undefined;

/** Read once. A missing key turns push off; a malformed one does too, logged once, never a crash. */
function load(): { projectId: string; auth: GoogleAuth } | null {
  if (sender !== undefined) return sender;
  sender = null;
  if (!FIREBASE_SERVICE_ACCOUNT_BASE64) {
    logger.info("Push: FIREBASE_SERVICE_ACCOUNT_BASE64 is not set, so push notifications are off");
    return sender;
  }
  try {
    const credentials = JSON.parse(Buffer.from(FIREBASE_SERVICE_ACCOUNT_BASE64, "base64").toString("utf8")) as Credentials;
    if (!credentials.project_id || !credentials.client_email || !credentials.private_key) throw new Error("incomplete service account key");
    sender = {
      projectId: credentials.project_id,
      auth: new GoogleAuth({ credentials, scopes: ["https://www.googleapis.com/auth/firebase.messaging"] }),
    };
  } catch (err) {
    logger.error("Push: FIREBASE_SERVICE_ACCOUNT_BASE64 could not be read, so push notifications are off", {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return sender;
}

interface FcmErrorBody {
  error?: { status?: string; details?: { "@type"?: string; errorCode?: string }[] };
}

function failure(err: unknown): FcmResult {
  const response = (err as { response?: { status?: number; data?: FcmErrorBody } }).response;
  const body = response?.data?.error;
  const code = body?.details?.find((d) => d.errorCode)?.errorCode ?? body?.status ?? (response?.status ? `HTTP_${response.status}` : "NETWORK");
  return { ok: false, unregistered: code === "UNREGISTERED" || code === "SENDER_ID_MISMATCH", code };
}

/** A tiny FCM client: the API only ever sends to one device token or one topic at a time, which is
 * one authorized POST, so this needs no firebase-admin. Specs replace `send` and `configured`
 * (test/support/fcm-test-double.ts). */
export const Fcm = {
  configured(): boolean {
    return load() !== null;
  },

  async send(message: FcmMessage): Promise<FcmResult> {
    const s = load();
    if (!s) return { ok: false, unregistered: false, code: "NOT_CONFIGURED" };
    try {
      await s.auth.request({
        url: `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(s.projectId)}/messages:send`,
        method: "POST",
        data: { message },
        timeout: 10_000,
      });
      return { ok: true };
    } catch (err) {
      return failure(err);
    }
  },
};
