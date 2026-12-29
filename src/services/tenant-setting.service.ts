import AuthRepo from "../repositories/auth.repository";
import SecurityAuditSvc from "./security-audit.service";
import TenantRepo from "../repositories/tenant.repository";
import TenantSettingRepo from "../repositories/tenant-setting.repository";
import BulkApprovalRunner from "../queues/bulk-approval.runner";
import HttpError from "../utils/http-error";
import { redis } from "../lib/redis";
import { asTenantCode, type TenantCode } from "../types/tenant-code";
import { TENANT_SETTING_KEYS, TENANT_SETTINGS_CACHE_TTL_S, VIDEO_BIG_COST_USD, VIDEO_HOLD_REASONS } from "../constants";

const autoApproveCacheKey = (tenantId: string) => `tenant-settings:${tenantId}:${TENANT_SETTING_KEYS.signupAutoApprove}`;
const bigVideosCacheKey = (tenantId: string) => `tenant-settings:${tenantId}:${TENANT_SETTING_KEYS.videoAllowBigVideos}`;

export default class TenantSettingSvc {
  /** Whether signups under this Tenant skip manual approval. Off by default (no row), and
   * always off for a user with no Tenant — nothing to look the switch up on, so they wait
   * for an admin like before. Read on every signup/verification, hence the cache. */
  static async isAutoApproveOn(tenantId: string | null): Promise<boolean> {
    if (!tenantId) return false;

    const cacheKey = autoApproveCacheKey(tenantId);
    const cached = await redis.get<boolean>(cacheKey);
    if (cached !== null) return cached;

    const row = await TenantSettingRepo.find(tenantId, TENANT_SETTING_KEYS.signupAutoApprove);
    const enabled = row?.value === true;
    await redis.set(cacheKey, enabled, TENANT_SETTINGS_CACHE_TTL_S);
    return enabled;
  }

  /** Whether a video whose estimated analysis cost passes VIDEO_BIG_COST_USD is analyzed in this
   * Tenant (VideoAnalysisSvc). Off by default (no row), and off for a video with no Tenant. */
  static async isBigVideosAllowed(tenantId: string | null): Promise<boolean> {
    if (!tenantId) return false;
    const cacheKey = bigVideosCacheKey(tenantId);
    const cached = await redis.get<boolean>(cacheKey);
    if (cached !== null) return cached;
    const row = await TenantSettingRepo.find(tenantId, TENANT_SETTING_KEYS.videoAllowBigVideos);
    const allowed = row?.value === true;
    await redis.set(cacheKey, allowed, TENANT_SETTINGS_CACHE_TTL_S);
    return allowed;
  }

  /** The "Allow big videos" button in ilovelawyer-admin, one per Tenant. Turning it on starts every
   * big video this Tenant was holding. */
  static async setAllowBigVideos(code: TenantCode, allowed: boolean, adminId: string) {
    const tenant = await TenantRepo.findByCode(code);
    if (!tenant) throw new HttpError(`Unknown tenant ${code}`, 404);

    const before = await TenantSettingRepo.find(tenant.id, TENANT_SETTING_KEYS.videoAllowBigVideos);
    await TenantSettingRepo.upsert(tenant.id, TENANT_SETTING_KEYS.videoAllowBigVideos, allowed, adminId);
    await redis.del(bigVideosCacheKey(tenant.id));

    await SecurityAuditSvc.record({
      action: "admin.settings.video_allow_big_videos_changed",
      actorId: adminId,
      organizationId: null,
      targetType: "tenant",
      targetId: code,
      payload: { from: before?.value === true, to: allowed },
    });

    if (allowed) {
      // Imported here: the video queue reaches back into this service for the setting.
      const { default: VideoAnalysisSvc } = await import("./video-analysis.service");
      // Allowing big videos also lifts the user and tenant monthly limits here (holdReasonFor).
      for (const reason of [VIDEO_HOLD_REASONS.bigVideo, VIDEO_HOLD_REASONS.userMonthlyLimit, VIDEO_HOLD_REASONS.tenantMonthlyLimit]) {
        await VideoAnalysisSvc.releaseHeld(tenant.id, reason);
      }
    }
  }

  /** The admin Settings page: one entry per Tenant with its switch, pending backlog and any
   * in-flight/recent "Approve all pending" run. Deliberately uncached — the page polls this
   * while a run is going and needs live counts. */
  static async listForAdmin() {
    const [tenants, rows, bigVideoRows] = await Promise.all([
      TenantRepo.listAll(),
      TenantSettingRepo.findAllForKey(TENANT_SETTING_KEYS.signupAutoApprove),
      TenantSettingRepo.findAllForKey(TENANT_SETTING_KEYS.videoAllowBigVideos),
    ]);

    return Promise.all(
      tenants.map(async (tenant) => {
        const row = rows.find((r) => r.tenantId === tenant.id);
        const bigVideoRow = bigVideoRows.find((r) => r.tenantId === tenant.id);
        const code = asTenantCode(tenant.code);
        const [pendingCount, bulkApproval] = await Promise.all([
          AuthRepo.countApprovablePending(tenant.id),
          BulkApprovalRunner.getProgress(code),
        ]);
        return {
          code,
          name: tenant.name,
          planTrialDays: tenant.planTrialDays,
          autoApproveSignups: row?.value === true,
          updatedAt: row?.updatedAt ?? null,
          updatedBy: row?.updatedBy ?? null,
          pendingCount,
          bulkApproval,
          videoAnalysis: {
            allowBigVideos: bigVideoRow?.value === true,
            bigVideoCostUsd: VIDEO_BIG_COST_USD,
            updatedAt: bigVideoRow?.updatedAt ?? null,
            updatedBy: bigVideoRow?.updatedBy ?? null,
          },
        };
      }),
    );
  }

  static async setPlanTrialDays(code: TenantCode, days: number, adminId: string) {
    const tenant = await TenantRepo.findByCode(code);
    if (!tenant) throw new HttpError(`Unknown tenant ${code}`, 404);
    await TenantRepo.setPlanTrialDays(code, days);
    await SecurityAuditSvc.record({
      action: "admin.settings.plan_trial_days_changed", actorId: adminId, organizationId: null,
      targetType: "tenant", targetId: code, payload: { from: tenant.planTrialDays, to: days },
    });
  }

  static async setAutoApprove(code: TenantCode, enabled: boolean, adminId: string) {
    const tenant = await TenantRepo.findByCode(code);
    if (!tenant) throw new HttpError(`Unknown tenant ${code}`, 404);

    const before = await TenantSettingRepo.find(tenant.id, TENANT_SETTING_KEYS.signupAutoApprove);
    await TenantSettingRepo.upsert(tenant.id, TENANT_SETTING_KEYS.signupAutoApprove, enabled, adminId);
    await redis.del(autoApproveCacheKey(tenant.id));

    await SecurityAuditSvc.record({
      action: "admin.settings.signup_auto_approve_changed",
      actorId: adminId,
      organizationId: null,
      targetType: "tenant",
      targetId: code,
      payload: { from: before?.value === true, to: enabled },
    });

    const all = await TenantSettingSvc.listForAdmin();
    return all.find((t) => t.code === code)!;
  }
}
