import express, { NextFunction, Request, Response } from "express";
import Joi from "joi";
import { GRAPHIFY_API_KEY, GRAPHIFY_CALLBACK_SECRET } from "../config";
import GraphifyInternalSvc from "../services/graphify-internal.service";
import asyncHandler from "../utils/async-handler";
import { GRAPHIFY_SIGNATURE_HEADER, graphifyKeyMatches, verifyGraphifySignature } from "../utils/graphify-signature";

/**
 * Service-to-service routes for ilovelawyer-graphify, mounted at /api/internal/graphify in app.ts ahead of
 * express.json() (the callback's signature is over the raw bytes). Every route needs
 * `Authorization: Bearer GRAPHIFY_API_KEY`; the callback is also HMAC-signed with GRAPHIFY_CALLBACK_SECRET.
 * No user session: graphify sees only what GraphifyInternalSvc serves (READY documents of client cases).
 */
const router = express.Router();

function requireGraphifyKey(req: Request, res: Response, next: NextFunction) {
  if (!GRAPHIFY_API_KEY) return res.status(503).json({ message: "Graphify is not configured", code: "GRAPHIFY_DISABLED" });
  const header = req.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!graphifyKeyMatches(token, GRAPHIFY_API_KEY)) return res.status(401).json({ message: "Unauthorized" });
  next();
}

const idParam = Joi.string().max(64).pattern(/^[A-Za-z0-9-]+$/).required();
const chunkQuery = Joi.object({
  after: Joi.number().integer().min(-1).default(-1),
  limit: Joi.number().integer().min(1).max(500).default(200),
});

router.use(requireGraphifyKey);

router.get(
  "/documents/:id",
  asyncHandler(async (req: Request, res: Response) => {
    if (idParam.validate(req.params.id).error) return res.status(400).json({ message: "Invalid document id" });
    const doc = await GraphifyInternalSvc.document(req.params.id);
    if (!doc) return res.status(404).json({ message: "Document not found" });
    res.json(doc);
  }),
);

router.get(
  "/documents/:id/chunks",
  asyncHandler(async (req: Request, res: Response) => {
    if (idParam.validate(req.params.id).error) return res.status(400).json({ message: "Invalid document id" });
    const { error, value } = chunkQuery.validate(req.query, { stripUnknown: true });
    if (error) return res.status(400).json({ message: error.message });
    const page = await GraphifyInternalSvc.chunks(req.params.id, value.after, value.limit);
    if (!page) return res.status(404).json({ message: "Document not found" });
    res.json(page);
  }),
);

router.post(
  "/callback",
  express.raw({ type: "application/json", limit: "64kb" }),
  asyncHandler(async (req: Request, res: Response) => {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    if (!verifyGraphifySignature(raw, req.get(GRAPHIFY_SIGNATURE_HEADER), GRAPHIFY_CALLBACK_SECRET)) {
      return res.status(401).json({ message: "Invalid signature" });
    }
    if (!(await GraphifyInternalSvc.graphUpdated(raw))) return res.status(400).json({ message: "Unknown callback" });
    res.status(204).end();
  }),
);

export default router;
