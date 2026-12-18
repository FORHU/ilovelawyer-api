import type { Notification, PushDevice } from "@prisma/client";
import { Fcm, type FcmMessage } from "../lib/fcm";
import PushDeviceRepo from "../repositories/push-device.repository";
import PushPrefs from "./push-preferences.service";
import prisma from "../lib/prisma";
import { publishedNoticeVersion } from "../constants/auth.constants";
import { TENANT_CODES, type TenantCode } from "../types/tenant-code";
import logger from "../utils/logger";

/** Pages of the client mobile app a push may open. Lawyer links (/homepage/...) never reach a
 * client's phone; the app checks the link again before opening it. */
const CLIENT_LINK = /^\/(?:cases|notifications|settings)(?:[/?]|$)/;

/** The lock screen gets the title and this line only: what happened stays behind sign-in, as in
 * the request emails (a refund's amount, a case's details). */
const LOCK_SCREEN_LINE = {
  ko: "앱에서 자세한 내용을 확인하세요.",
  en: "Open the app to see the details.",
};

/** The Android channels MainActivity creates. */
function channelFor(type: string): string {
  return type === "SYSTEM" ? "account" : "case_updates";
}

/** The topic every signed-in client phone of a market subscribes to (the app's PushRegistrar). Dev and
 * prod are separate Firebase projects, so the name needs no tier. */
export function clientTopic(tenant: TenantCode): string {
  return `${tenant.toLowerCase()}-clients`;
}

/** What a notices-changed broadcast asks the app to check again: the privacy notice, or a PH
 * client's AI provider notices. */
export type NoticesChanged = "privacy" | "ai";

/** TenantSetting key holding the client privacy notice revision the phones were last told about. */
const PRIVACY_BROADCAST_KEY = "push.clientPrivacyNotice";

export function pushLink(link: string | null): string {
  return link && CLIENT_LINK.test(link) ? link : "/notifications";
}

export function pushMessage(notification: Notification, device: PushDevice): FcmMessage {
  return {
    token: device.token,
    notification: {
      title: notification.title,
      body: device.locale === "ko" ? LOCK_SCREEN_LINE.ko : LOCK_SCREEN_LINE.en,
    },
    data: {
      link: pushLink(notification.link),
      notificationId: notification.id,
      type: notification.type,
      tenant: device.tenantCode,
      userId: notification.userId,
    },
    android: { priority: "HIGH", notification: { channel_id: channelFor(notification.type), tag: notification.id } },
  };
}

/**
 * Push notifications to the client mobile app (FCM). A third output of NotificationSvc.announce,
 * beside the bell row and the socket event, and best effort like emitToUser: it never throws into
 * the action that raised the notification, and a client whose push fails still has the row.
 */
export default class PushSvc {
  /** Resolves once every device of the user was tried; never rejects. */
  static async toUser(notification: Notification): Promise<void> {
    try {
      if (!Fcm.configured()) return;
      const devices = await PushDeviceRepo.forUser(notification.userId);
      if (!devices.length || !(await PushPrefs.allows(notification.userId, notification.type))) return;
      const results = await Promise.all(devices.map((device) => Fcm.send(pushMessage(notification, device))));
      const dead = devices.filter((_, i) => {
        const r = results[i]!;
        return !r.ok && r.unregistered;
      });
      if (dead.length) await PushDeviceRepo.removeTokens(dead.map((d) => d.token));
      const failed = results.filter((r): r is Extract<typeof r, { ok: false }> => !r.ok && !r.unregistered);
      if (failed.length) {
        logger.warn("Push: some sends failed", { notificationId: notification.id, failed: failed.length, code: failed[0]!.code });
      }
    } catch (err) {
      logger.warn("Push: send failed", { err, notificationId: notification.id });
    }
  }

  /**
   * A data-only message to every client phone of a market: nothing shows in the tray. An open app
   * runs the check it already has (the privacy banner, the PH AI provider toast); an app in the
   * background makes the same check when it comes back. Best effort; never rejects.
   */
  static async toTopic(tenant: TenantCode, kind: NoticesChanged): Promise<void> {
    try {
      if (!Fcm.configured()) return;
      const result = await Fcm.send({
        topic: clientTopic(tenant),
        data: { type: "notices-changed", kind, tenant },
        android: { priority: "NORMAL" },
      });
      if (!result.ok) logger.warn("Push: broadcast failed", { tenant, kind, code: result.code });
    } catch (err) {
      logger.warn("Push: broadcast failed", { err, tenant, kind });
    }
  }

  /**
   * Run once at boot. A deploy that changes PRIVACY_NOTICE_VERSION_<site>_CLIENT tells that market's
   * phones to look at the privacy notice again, so an open app shows the banner without a new sign-in.
   * The first boot only records the revision. With several API instances, only the one whose update
   * lands sends the broadcast. Never rejects.
   */
  static async announcePrivacyRevisions(): Promise<void> {
    if (!Fcm.configured()) return;
    for (const tenant of TENANT_CODES) {
      try {
        const version = publishedNoticeVersion("USER", tenant);
        if (!version) continue;
        const row = await prisma.tenant.findUnique({ where: { code: tenant }, select: { id: true } });
        if (!row) continue;
        const value = { version };
        const created = await prisma.tenantSetting.createMany({ data: [{ tenantId: row.id, key: PRIVACY_BROADCAST_KEY, value }], skipDuplicates: true });
        if (created.count) continue;
        const changed = await prisma.tenantSetting.updateMany({
          where: { tenantId: row.id, key: PRIVACY_BROADCAST_KEY, NOT: { value: { equals: value } } },
          data: { value },
        });
        if (changed.count) await PushSvc.toTopic(tenant, "privacy");
      } catch (err) {
        logger.warn("Push: privacy notice broadcast check failed", { err, tenant });
      }
    }
  }
}
