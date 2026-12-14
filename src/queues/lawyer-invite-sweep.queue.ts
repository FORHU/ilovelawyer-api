import cron, { type ScheduledTask } from "node-cron";
import LawyerInviteSvc from "../services/lawyer-invite.service";
import { withCronLock } from "../lib/cron-lock";
import logger from "../utils/logger";

/** Hourly: the reminder goes LAWYER_INVITE_REMINDER_HOURS (24) before the link expires, so up to an
 * hour later is still on time. */
const SCHEDULE = "0 * * * *";

/**
 * The admin lawyer invite's "expires soon" email (LawyerInviteSvc.remindDue). Expiry itself needs no
 * job: an invite past expiresAt simply reads as EXPIRED.
 */
export default class LawyerInviteSweepQueue {
  private static task: ScheduledTask | null = null;
  private static ticking = false;

  static start(): void {
    if (this.task) return;
    this.task = cron.schedule(
      SCHEDULE,
      () => withCronLock("lawyer-invite-sweep", async () => void (await this.tick())).catch((err) => logger.error("Lawyer invite sweep: run failed", { err })),
      { name: "lawyer-invite-sweep", timezone: "UTC", noOverlap: true },
    );
    logger.info("Lawyer invite sweep: cron job scheduled", { schedule: SCHEDULE });
  }

  /** One sweep: how many reminders went. Called by the cron schedule; exposed for tests. */
  static async tick(now: Date = new Date()): Promise<{ reminded: number }> {
    if (this.ticking) return { reminded: 0 };
    this.ticking = true;
    try {
      const reminded = await LawyerInviteSvc.remindDue(now);
      if (reminded) logger.info("Lawyer invite sweep: run finished", { reminded });
      return { reminded };
    } catch (err) {
      logger.error("Lawyer invite sweep: reminders failed", { err });
      return { reminded: 0 };
    } finally {
      this.ticking = false;
    }
  }
}
