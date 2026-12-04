import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import LawyerUploadCtrl from "../controllers/lawyer-upload.controller";

/** /api/storage — the signed-in lawyer's own storage usage (the storage bar). */
const router = express.Router();

router.use(validSession, asyncHandler(requireLawyer));

router.get("/usage", asyncHandler(LawyerUploadCtrl.usage));

export default router;
