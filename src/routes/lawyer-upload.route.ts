import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import resolveOrganization from "../middleware/resolve-organization.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import LawyerUploadCtrl from "../controllers/lawyer-upload.controller";

/** /api/lawyer/uploads — the lawyer app's uploads, limited only by the lawyer's storage quota. */
const router = express.Router();

router.use(validSession, asyncHandler(requireLawyer), asyncHandler(resolveOrganization));

router.post("/presign", asyncHandler(LawyerUploadCtrl.presign));
router.post("/confirm", asyncHandler(LawyerUploadCtrl.confirm));
router.post("/multipart/complete", asyncHandler(LawyerUploadCtrl.completeMultipart));
router.post("/cancel", asyncHandler(LawyerUploadCtrl.cancel));

export default router;
