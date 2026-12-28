/** Loaded before every spec (package.json "test" --require), next to the other doubles. Without it,
 * a developer whose .env holds the dev FIREBASE_SERVICE_ACCOUNT_BASE64 would push to real phones
 * from any spec that raises a notification. Push is off here by default; a spec that tests it
 * turns it on with fcmDouble.enable() and reads what would have been sent. */
import { Fcm, type FcmMessage, type FcmResult } from "../../src/lib/fcm";

export const fcmDouble = {
  sent: [] as FcmMessage[],
  on: false,
  /** The answer for each message; a spec replaces it to fake FCM errors. */
  reply: (_message: FcmMessage): FcmResult => ({ ok: true }),
  enable() {
    this.on = true;
    this.sent.length = 0;
    this.reply = () => ({ ok: true });
  },
  reset() {
    this.on = false;
    this.sent.length = 0;
    this.reply = () => ({ ok: true });
  },
};

Fcm.configured = () => fcmDouble.on;
Fcm.send = async (message: FcmMessage) => {
  fcmDouble.sent.push(message);
  return fcmDouble.reply(message);
};
