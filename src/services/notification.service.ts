import type { Notification } from "@prisma/client";
import NotificationRepo from "../repositories/notification.repository";
import { emitToUser } from "../lib/socket";
import PushSvc from "./push.service";

export default class NotificationSvc {
  static async list(userId: string, organizationId: string | null, filters: { limit?: number; cursor?: string; unreadOnly?: boolean; type?: string }) {
    const notifications = await NotificationRepo.findMany(userId, organizationId, filters);
    const nextCursor = filters.limit && notifications.length === filters.limit ? notifications[notifications.length - 1]!.id : null;
    return { notifications, nextCursor };
  }

  static async unreadCount(userId: string, organizationId: string | null) {
    return NotificationRepo.countUnread(userId, organizationId);
  }

  static async markRead(id: string, userId: string) {
    await NotificationRepo.markRead(id, userId);
  }

  static async markAllRead(userId: string, organizationId: string | null) {
    await NotificationRepo.markAllRead(userId, organizationId);
  }

  /**
   * The one entry point every other part of the backend should call to raise a notification
   * (the reminder queue, case-sharing, event creation, future workflow triggers) — keeps
   * row-shape validation and the real-time push in one place instead of every caller building
   * a Prisma payload by hand and remembering to emit. The socket push is a live-update
   * shortcut only: emitToUser is best-effort and never throws, so a client that's offline or
   * never connects still sees this via the normal GET /api/notifications poll/refetch.
   */
  static async create(input: { userId: string; organizationId?: string; type: "EVENT_REMINDER" | "CASE_UPDATE" | "CLIENT_REQUEST" | "SYSTEM" | "STORY_READY" | "EVIDENCE_READY"; title: string; message: string; link?: string }) {
    const notification = await NotificationRepo.create(input);
    NotificationSvc.announce(notification);
    return notification;
  }

  /**
   * Tells the user about a notification row that already exists: live over the socket, and as a
   * push to their phones (PushSvc). create() calls it; so does code that has to write the row
   * itself, such as inside its own transaction (the KR approval alert, the case-limit notice).
   * Both outputs are best effort and never throw.
   */
  static announce(notification: Notification): void {
    emitToUser(notification.userId, "notification:new", notification);
    void PushSvc.toUser(notification);
  }
}
