import express from "express";
import asyncHandler from "../utils/async-handler";
import { supportTenant } from "../lib/support-tenant";
import { isTenantCode } from "../types/tenant-code";
import SupportContent from "../controllers/support-content-admin.controller";
import SupportTicket from "../controllers/support-ticket-admin.controller";
import Routing from "../controllers/persona-routing-override.controller";
import RatingModeration from "../controllers/rating-moderation.controller";
import { modelPolicy, publishNotice, savePolicy, withdrawNotice } from "../services/ai-model-policy.service";
import KrAiTransferNoticeSvc from "../services/kr-ai-transfer-notice.service";
import HttpError from "../utils/http-error";

const router = express.Router({ mergeParams: true });
router.use((req, res, next) => {
  const code = (req.params as { code?: string }).code;
  if (!isTenantCode(code)) return res.status(400).json({ message: "Unknown tenant" });
  return supportTenant.run(code, next);
});
router.get("/support/content/draft", asyncHandler(SupportContent.getDraft));
router.use("/ai-transfer-notice", (req, _res, next) => {
  if (supportTenant.getStore() !== "KR") return next(new HttpError("Notice unavailable for this tenant.", 404));
  return next();
});
router.get("/ai-transfer-notice", asyncHandler(async (_req, res) => {
  res.json(await KrAiTransferNoticeSvc.get());
}));
router.put("/ai-transfer-notice/draft", asyncHandler(async (req, res) => {
  res.json(await KrAiTransferNoticeSvc.saveDraft(req.body?.en, req.body?.ko, req.body?.revision, req.user.userId));
}));
router.post("/ai-transfer-notice/publish", asyncHandler(async (req, res) => {
  res.json(await KrAiTransferNoticeSvc.publish(req.body?.revision, req.user.userId));
}));
router.post("/ai-transfer-notice/legacy-import", asyncHandler(async (req, res) => {
  res.json(await KrAiTransferNoticeSvc.publish(req.body?.revision, req.user.userId, true));
}));
router.put("/support/content/draft", asyncHandler(SupportContent.updateDraft));
router.post("/support/content/draft/validate", asyncHandler(SupportContent.validateDraft));
router.post("/support/content/publish", asyncHandler(SupportContent.publish));
router.get("/support/content/versions", asyncHandler(SupportContent.listVersions));
router.get("/support/content/versions/:version", asyncHandler(SupportContent.getVersion));
router.post("/support/content/versions/:version/rollback", asyncHandler(SupportContent.rollback));
router.get("/support/actions", asyncHandler(SupportContent.listActions));
router.get("/support/tickets", asyncHandler(SupportTicket.list));
router.get("/support/tickets/:id", asyncHandler(SupportTicket.get));
router.post("/support/tickets/:id/replies", asyncHandler(SupportTicket.reply));
router.post("/support/tickets/:id/resolve", asyncHandler(SupportTicket.resolve));
router.post("/support/tickets/:id/reopen", asyncHandler(SupportTicket.reopen));
router.get("/support/report", asyncHandler(SupportTicket.report));
router.get("/persona-routing", asyncHandler(Routing.listForAdmin));
router.get("/lawyer-ratings", asyncHandler(RatingModeration.list));
router.post("/lawyer-ratings/:id/hide", asyncHandler(RatingModeration.hide));
router.get("/ai-model-policy", asyncHandler(async (_req, res) => {
  res.json(await modelPolicy(supportTenant.getStore()!));
}));
router.put("/ai-model-policy", asyncHandler(async (req, res) => {
  res.json(await savePolicy(supportTenant.getStore()!, req.body, req.user.userId));
}));
router.post("/ai-model-policy/notices", asyncHandler(async (req, res) => {
  res.json(await publishNotice(supportTenant.getStore()!, req.user.userId, req.body));
}));
router.delete("/ai-model-policy/notices/:audience/:model", asyncHandler(async (req, res) => {
  res.json(await withdrawNotice(supportTenant.getStore()!, req.user.userId, req.params.audience, req.params.model, req.body?.publishedAt));
}));
router.patch("/persona-routing/:persona", asyncHandler(Routing.update));

export const tenantSharedAdminRouter = router;
export default router;
