import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import requireAdmin from "../middleware/require-admin.middleware";
import AdminCtrl from "../controllers/admin.controller";
import SecurityAuditCtrl from "../controllers/security-audit.controller";
import LlmUsageCtrl from "../controllers/llm-usage.controller";
import PersonaRoutingOverrideCtrl from "../controllers/persona-routing-override.controller";
import ClientBillingAdminCtrl from "../controllers/client-billing-admin.controller";
import ClientRequestAdminCtrl from "../controllers/client-request-admin.controller";
import ClientPricingAdminCtrl from "../controllers/client-pricing-admin.controller";
import LawyerPricingAdminCtrl from "../controllers/lawyer-pricing-admin.controller";
import PayoutAdminCtrl from "../controllers/payout-admin.controller";
import PracticeAreaAdminCtrl from "../controllers/practice-area-admin.controller";
import LawyerInviteCtrl from "../controllers/lawyer-invite.controller";
import CaseAreaAdminCtrl from "../controllers/case-area-admin.controller";
import SupportContentAdminCtrl from "../controllers/support-content-admin.controller";
import SupportTicketAdminCtrl from "../controllers/support-ticket-admin.controller";
import { enterAdminTenant, registerTenantParams } from "../middleware/admin-tenant.middleware";
import { tenantSharedAdminRouter } from "./tenant-shared-admin.route";

const router = express.Router();
registerTenantParams(router);

router.get("/users", asyncHandler(AdminCtrl.listUsers));
router.get("/audit-events", asyncHandler(AdminCtrl.listAuditEvents));
router.get("/feedback", asyncHandler(AdminCtrl.listFeedback));

router.get("/law/search", asyncHandler(AdminCtrl.searchLaw));
router.get("/law", asyncHandler(AdminCtrl.listLaw));

router.post("/users/:id/export", asyncHandler(AdminCtrl.exportUserData));
router.post("/users/:id/approve", asyncHandler(AdminCtrl.approveUser));
router.post("/users/:id/deny", asyncHandler(AdminCtrl.denyUser));
router.post("/users/:id/reactivate", asyncHandler(AdminCtrl.reactivateUser));
router.post("/users/:id/block", asyncHandler(AdminCtrl.blockUser));
router.post("/users/:id/unblock", asyncHandler(AdminCtrl.unblockUser));
router.post("/users/:id/verify-email", asyncHandler(AdminCtrl.verifyUserEmail));
router.patch("/users/:id/tenant", asyncHandler(AdminCtrl.changeUserTenant));
router.delete("/users/:id", asyncHandler(AdminCtrl.deleteUser));

router.get("/lawyer-verifications", asyncHandler(AdminCtrl.listLawyerVerifications));
router.post("/lawyer-verifications/:userId/verify", asyncHandler(AdminCtrl.verifyLawyer));
router.post("/lawyer-verifications/:userId/reject", asyncHandler(AdminCtrl.rejectLawyer));

// A platform admin's invitations to lawyers: solo, first application verified on submission, and a
// free trial of the admin's chosen length (LawyerInviteSvc, docs/adr/0023).
router.get("/lawyer-invites", asyncHandler(LawyerInviteCtrl.list));
router.post("/lawyer-invites", asyncHandler(LawyerInviteCtrl.create));
router.post("/lawyer-invites/bulk", asyncHandler(LawyerInviteCtrl.createMany));
router.post("/lawyer-invites/:id/resend", asyncHandler(LawyerInviteCtrl.resend));
router.post("/lawyer-invites/:id/revoke", asyncHandler(LawyerInviteCtrl.revoke));

// The practice areas lawyers pick on their Lawyer Application, per site (PracticeAreaSvc).
router.get("/practice-areas", asyncHandler(PracticeAreaAdminCtrl.list));
router.post("/practice-areas", asyncHandler(PracticeAreaAdminCtrl.create));
router.post("/practice-areas/reorder", asyncHandler(PracticeAreaAdminCtrl.reorder));
router.patch("/practice-areas/:id", asyncHandler(PracticeAreaAdminCtrl.update));
router.delete("/practice-areas/:id", asyncHandler(PracticeAreaAdminCtrl.delete));
// The Support Chat's content: one draft, published as immutable versions (SupportContentSvc).
router.get("/support/content/draft", asyncHandler(SupportContentAdminCtrl.getDraft));
router.put("/support/content/draft", asyncHandler(SupportContentAdminCtrl.updateDraft));
router.post("/support/content/draft/validate", asyncHandler(SupportContentAdminCtrl.validateDraft));
router.post("/support/content/publish", asyncHandler(SupportContentAdminCtrl.publish));
router.get("/support/content/versions", asyncHandler(SupportContentAdminCtrl.listVersions));
router.get("/support/content/versions/:version", asyncHandler(SupportContentAdminCtrl.getVersion));
router.post("/support/content/versions/:version/rollback", asyncHandler(SupportContentAdminCtrl.rollback));
router.get("/support/actions", asyncHandler(SupportContentAdminCtrl.listActions));

// The Support Tickets inbox and the Support Chat's outcome report (SupportTicketSvc, SupportOutcomeSvc).
router.get("/support/tickets", asyncHandler(SupportTicketAdminCtrl.list));
router.get("/support/tickets/:id", asyncHandler(SupportTicketAdminCtrl.get));
router.post("/support/tickets/:id/replies", asyncHandler(SupportTicketAdminCtrl.reply));
router.post("/support/tickets/:id/resolve", asyncHandler(SupportTicketAdminCtrl.resolve));
router.post("/support/tickets/:id/reopen", asyncHandler(SupportTicketAdminCtrl.reopen));
router.get("/support/report", asyncHandler(SupportTicketAdminCtrl.report));

// The kinds of problem a client's case can be about (CaseAreaSvc).
router.get("/case-areas", asyncHandler(CaseAreaAdminCtrl.list));
router.post("/case-areas", asyncHandler(CaseAreaAdminCtrl.create));
router.post("/case-areas/reorder", asyncHandler(CaseAreaAdminCtrl.reorder));
router.patch("/case-areas/:id", asyncHandler(CaseAreaAdminCtrl.update));
router.delete("/case-areas/:id", asyncHandler(CaseAreaAdminCtrl.delete));

router.get("/settings", asyncHandler(AdminCtrl.getSettings));
router.patch("/settings/tenants/:code", asyncHandler(AdminCtrl.updateTenantSettings));
router.get("/settings/tenants/:code/payment-plans", asyncHandler(AdminCtrl.listPaymentPlans));
router.post("/settings/tenants/:code/payment-plans", asyncHandler(AdminCtrl.createPaymentPlan));
router.put("/settings/tenants/:code/payment-plans/currency", asyncHandler(AdminCtrl.changePaymentPlanCurrency));
router.patch("/settings/tenants/:code/payment-plans/:planId", asyncHandler(AdminCtrl.updatePaymentPlan));
router.delete("/settings/tenants/:code/payment-plans/:planId", asyncHandler(AdminCtrl.deactivatePaymentPlan));
router.post("/tenants/:code/approve-pending", asyncHandler(AdminCtrl.approvePending));

// The client app's per-tenant prices and promo codes (ClientPricingSvc).
router.get("/settings/client-pricing", asyncHandler(ClientPricingAdminCtrl.get));
router.patch("/settings/tenants/:code/client-pricing/case", asyncHandler(ClientPricingAdminCtrl.updateCase));
router.post("/settings/tenants/:code/client-pricing/packs", asyncHandler(ClientPricingAdminCtrl.createPack));
router.patch("/settings/client-pricing/packs/:id", asyncHandler(ClientPricingAdminCtrl.updatePack));
router.post("/settings/client-pricing/packs/:id/default", asyncHandler(ClientPricingAdminCtrl.setDefaultPack));
router.post("/settings/tenants/:code/client-promos", asyncHandler(ClientPricingAdminCtrl.createPromo));
router.patch("/settings/client-promos/:id", asyncHandler(ClientPricingAdminCtrl.updatePromo));
// What lawyers pay per tenant: the introduction fee and the AI top-up packs (LawyerPricingSvc, #598).
router.get("/settings/lawyer-pricing", asyncHandler(LawyerPricingAdminCtrl.get));
router.patch("/settings/tenants/:code/lawyer-pricing/intro-fee", asyncHandler(LawyerPricingAdminCtrl.updateIntroFee));
router.post("/settings/tenants/:code/lawyer-pricing/packs", asyncHandler(LawyerPricingAdminCtrl.createPack));
router.patch("/settings/lawyer-pricing/packs/:id", asyncHandler(LawyerPricingAdminCtrl.updatePack));
// Quotation payments per tenant: the platform fee deducted from a lawyer's quote, the earnings hold and
// the minimum withdrawal (PayoutSettingsSvc).
router.get("/settings/payout-settings", asyncHandler(PayoutAdminCtrl.getSettings));
router.patch("/settings/tenants/:code/payout-settings", asyncHandler(PayoutAdminCtrl.updateSettings));

router.get("/audit-log", asyncHandler(SecurityAuditCtrl.listForAdmin));
router.get("/audit-log/export", asyncHandler(SecurityAuditCtrl.exportForAdmin));

router.get("/llm-usage/summary", asyncHandler(LlmUsageCtrl.summary));
router.get("/llm-usage/people", asyncHandler(LlmUsageCtrl.people));
router.get("/llm-usage", asyncHandler(LlmUsageCtrl.list));

// chat-wonder-v2-api's per-persona manual routing override (CW-8). The read chat-wonder itself
// polls is a separate, api-key-guarded route: /api/persona-routing.
router.get("/persona-routing", asyncHandler(PersonaRoutingOverrideCtrl.listForAdmin));
router.patch("/persona-routing/:persona", asyncHandler(PersonaRoutingOverrideCtrl.update));

router.get("/billing/summary", asyncHandler(ClientBillingAdminCtrl.summary));
router.get("/billing/clients/:userId", asyncHandler(ClientBillingAdminCtrl.client));
router.get("/billing", asyncHandler(ClientBillingAdminCtrl.list));
router.get("/billing/:id", asyncHandler(ClientBillingAdminCtrl.get));
router.post("/billing/:id/refund", asyncHandler(ClientBillingAdminCtrl.refund));

// The UK client-to-lawyer hand-off: requests, the firms' fees, and refunds of them (#520).
router.get("/client-requests/fees-summary", asyncHandler(ClientRequestAdminCtrl.feesSummary));
router.get("/client-requests", asyncHandler(ClientRequestAdminCtrl.listRequests));
router.get("/charges/:chargeId", asyncHandler(ClientRequestAdminCtrl.getCharge));
router.post("/charges/:chargeId/refund", asyncHandler(ClientRequestAdminCtrl.refundCharge));
// Clients paying lawyers' quotations through ilovelawyer, refunds of them, and the lawyers' wallets.
router.get("/quotation-payments", asyncHandler(PayoutAdminCtrl.listPayments));
router.post("/quotation-payments/:id/refund", asyncHandler(PayoutAdminCtrl.refundPayment));
// Lawyer Exits (#972): lawyers who stopped acting after the client paid, waiting on a refund decision.
router.get("/lawyer-exits", asyncHandler(PayoutAdminCtrl.listLawyerExits));
router.get("/lawyer-exits/:id", asyncHandler(PayoutAdminCtrl.getLawyerExit));
router.post("/lawyer-exits/:id/decide", asyncHandler(PayoutAdminCtrl.decideLawyerExit));
router.get("/wallets", asyncHandler(PayoutAdminCtrl.listWallets));
// Lawyers' monthly plan subscriptions: who's on which plan, behind on payment, or cancelling.
router.get("/lawyer-subscriptions", asyncHandler(PayoutAdminCtrl.listLawyerSubscriptions));

const admin = express.Router();
admin.use(validSession, requireAdmin);
// Legacy per-tenant bulk approval predates the tenant namespace.
admin.post("/tenants/:code/approve-pending", asyncHandler(AdminCtrl.approvePending));
admin.use("/tenants/:code", enterAdminTenant, tenantSharedAdminRouter, router, (_req, res) => { res.sendStatus(404); });
admin.use(router);
export default admin;
