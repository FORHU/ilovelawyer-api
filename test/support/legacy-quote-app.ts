import express from "express";
import asyncHandler from "../../src/utils/async-handler";
import validSession from "../../src/middleware/valid-session.middleware";
import resolveOrganization from "../../src/middleware/resolve-organization.middleware";
import requireClientAccount from "../../src/middleware/require-client-account.middleware";
import errorHandler from "../../src/middleware/error-handler.middleware";
import ClientRequestLawyerCtrl from "../../src/controllers/client-request-lawyer.controller";
import ClientRequestCtrl from "../../src/controllers/client-request.controller";

/**
 * The quote routes as they were before quotes were removed, mounted on a small app of their own.
 * The real app answers 409 QUOTATIONS_REMOVED on them (test/quotations-removed.spec.ts). The payment
 * code that is kept (pay, refund, wallet, Lawyer Exit, closing) still needs a quote that was sent and
 * accepted before the removal to start from, and these controllers and services are still in the code
 * until the quote code is deleted (R-10a); this lets those tests keep making one. Delete this file
 * with that code.
 */
const lawyer = express.Router();
lawyer.use(validSession, asyncHandler(resolveOrganization));
lawyer.post("/:id/quote", asyncHandler(ClientRequestLawyerCtrl.quote));
lawyer.put("/:id/quotation", asyncHandler(ClientRequestLawyerCtrl.saveQuotation));
lawyer.post("/:id/quotation/send", asyncHandler(ClientRequestLawyerCtrl.sendQuotation));
lawyer.post("/:id/quotation/withdraw", asyncHandler(ClientRequestLawyerCtrl.withdrawQuotation));

const client = express.Router();
client.use(validSession, asyncHandler(requireClientAccount));
client.post("/lawyer-requests/:id/confirm", asyncHandler(ClientRequestCtrl.confirm));
client.post("/lawyer-requests/:id/decline", asyncHandler(ClientRequestCtrl.decline));
client.post("/lawyer-requests/:id/quotations/:quotationId/accept", asyncHandler(ClientRequestCtrl.acceptQuotation));
client.post("/lawyer-requests/:id/quotations/:quotationId/reject", asyncHandler(ClientRequestCtrl.rejectQuotation));

const legacyQuoteApp = express();
legacyQuoteApp.use(express.json({ limit: "1mb" }));
legacyQuoteApp.use("/api/client-requests", lawyer);
legacyQuoteApp.use("/api/client", client);
legacyQuoteApp.use(errorHandler);

export default legacyQuoteApp;

/** Recreate the UK fee policy only for suites exercising the pre-cutover Stripe lifecycle.
 * The live routes and stored pre-cutover receipts are separately exercised without this fixture. */
export function useHistoricalUkPaymentPolicy() {
  const policy: typeof import("../../src/constants/client-request.constants") = require("../../src/constants/client-request.constants");
  const current = policy.paysLawyerDirectly;
  before(() => { policy.paysLawyerDirectly = (site) => site !== "UK" && current(site); });
  after(() => { policy.paysLawyerDirectly = current; });
}
