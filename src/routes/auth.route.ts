import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import { streamApprovedOriginal } from "../markets/kr/approved-original";
import AuthCtrl from "../controllers/auth.controller";
import nativeAuth from "./native-auth.route";

const router = express.Router();

router.use("/native", nativeAuth);
router.get("/approved-original/:caseId/:documentId", asyncHandler(streamApprovedOriginal));
router.post("/signup", asyncHandler(AuthCtrl.signup));
router.post("/send-otp", asyncHandler(AuthCtrl.sendOtp));
router.post("/cancel-signup", asyncHandler(AuthCtrl.cancelSignup));
router.post("/verify-otp", asyncHandler(AuthCtrl.verifyOtp));
router.post("/login", asyncHandler(AuthCtrl.login));
router.post("/update-required-password", asyncHandler(AuthCtrl.updateRequiredPassword));
router.post("/refresh", asyncHandler(AuthCtrl.refresh));
router.post("/logout", asyncHandler(AuthCtrl.logout));
router.post("/google", asyncHandler(AuthCtrl.google));
router.post("/google/link", asyncHandler(AuthCtrl.googleLink));
router.post("/google/refresh", validSession, asyncHandler(AuthCtrl.refreshGoogleToken));
router.post("/forgot-password", asyncHandler(AuthCtrl.forgotPassword));
router.get("/reset-password/validate", asyncHandler(AuthCtrl.validateResetToken));
router.post("/reset-password", asyncHandler(AuthCtrl.resetPassword));
router.post("/login-link/consume", asyncHandler(AuthCtrl.consumeLoginLink));

export default router;
