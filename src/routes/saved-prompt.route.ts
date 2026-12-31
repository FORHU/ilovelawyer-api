import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import resolveOrganization from "../middleware/resolve-organization.middleware";
import SavedPromptCtrl from "../controllers/saved-prompt.controller";

/** Saved prompts (PH lawyer features plan, feature 15). The workspace (X-Organization-Id) names
 * the firm whose shared prompts are listed or written. */
const router = express.Router();

router.use(validSession, asyncHandler(requireLawyer), asyncHandler(resolveOrganization));

router.get("/", asyncHandler(SavedPromptCtrl.list));
router.post("/", asyncHandler(SavedPromptCtrl.create));
router.patch("/:id", asyncHandler(SavedPromptCtrl.update));
router.post("/:id/archive", asyncHandler(SavedPromptCtrl.archive));

export default router;
