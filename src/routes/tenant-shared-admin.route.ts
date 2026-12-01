import express from "express";
import asyncHandler from "../utils/async-handler";
import { supportTenant } from "../lib/support-tenant";
import { isTenantCode } from "../types/tenant-code";
import SupportContent from "../controllers/support-content-admin.controller";
import SupportTicket from "../controllers/support-ticket-admin.controller";
import Routing from "../controllers/persona-routing-override.controller";

const router = express.Router({ mergeParams: true });
router.use((req, res, next) => {
  const code = (req.params as { code?: string }).code;
  if (!isTenantCode(code)) return res.status(400).json({ message: "Unknown tenant" });
  return supportTenant.run(code, next);
});
router.get("/support/content/draft", asyncHandler(SupportContent.getDraft));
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
router.patch("/persona-routing/:persona", asyncHandler(Routing.update));

export const tenantSharedAdminRouter = router;
export default router;
