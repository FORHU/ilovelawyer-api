import cron from "node-cron";
import { withCronLock } from "../lib/cron-lock";
import { pruneFinancialArchive } from "../services/financial-retention.service";
import logger from "../utils/logger";

export function scheduleFinancialRetention() {
  cron.schedule("45 3 * * *", () => withCronLock("financial-retention", async () => {
    await pruneFinancialArchive();
  }).catch(err => logger.error("Financial archive pruning failed", { err })), { timezone: "UTC" });
}
