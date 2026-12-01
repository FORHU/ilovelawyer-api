import express from "express";
import Joi from "joi";
import apiKeyMiddleware from "../middleware/api-key.middleware";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import { verifyTierClaim } from "../lib/tier-model-claim";
import TierModelBudgetSvc from "../services/tier-model-budget.service";

const router = express.Router();
router.use(apiKeyMiddleware);
const tokens = Joi.number().integer().min(0).max(5_000_000).required();
const base = { model: Joi.string().max(80).required(), callId: Joi.string().uuid().required(), inputTokens: tokens };
const authorize = Joi.object({ ...base, maxOutputTokens: tokens.min(1) });
const settle = Joi.object({ ...base, providerModel: Joi.string().max(160), cachedInputTokens: tokens, outputTokens: tokens });

router.post("/authorize", asyncHandler(async (req, res) => {
  const { error, value } = authorize.validate(req.body, { convert: false });
  if (error) throw new HttpError(error.message, 400);
  res.json(await TierModelBudgetSvc.authorize(verifyTierClaim(req.get("x-routing-tier")), value));
}));
router.post("/settle", asyncHandler(async (req, res) => {
  const { error, value } = settle.validate(req.body, { convert: false });
  if (error) throw new HttpError(error.message, 400);
  res.json(await TierModelBudgetSvc.settle(verifyTierClaim(req.get("x-routing-tier"), true), value));
}));
export default router;
