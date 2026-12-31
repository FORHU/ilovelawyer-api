import Joi from "joi";
import axios from "axios";
import express, { type Request } from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import { requireClientIntake } from "../middleware/require-client-site-feature.middleware";
import requireConsent from "../middleware/require-consent.middleware";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import { firmScope } from "../utils/workspace";
import { maskResidentNumbers } from "../utils/kr-resident-number";
import DocumentSvc from "../services/document.service";
import DocumentExtractionQueue from "../queues/document-extraction.queue";
import prisma from "../lib/prisma";
import {
  chooseConversationCase,
  caseConversationSource,
  conversationState,
  editConversationDraft,
  listConversations,
  openConversation,
  ownConversation,
  sendConversationTurn,
} from "../services/client-conversation.service";
import { presignClientDocumentSchema } from "../validation/client-case.validation";
import { caseIntakeMap } from "../services/intake-case-map.service";
import rateLimit from "express-rate-limit";

const router = express.Router();
const consent = requireConsent("AI_PROCESSING");
const limit = rateLimit({ windowMs: 600_000, max: 60, keyGenerator: (req) => req.user.userId });
const uuid = Joi.string().uuid();
const scope = (req: Request) => ({ workspace: clientWorkspaceOf(req), userId: req.user.userId });
function valid(schema: Joi.Schema, body: unknown) {
  const { value, error } = schema.required().validate(body);
  if (error) throw new HttpError(error.message, 400);
  return value;
}
const viewCase = (req: Request): string | undefined => req.query.viewCaseId === undefined ? undefined : valid(uuid, req.query.viewCaseId);
const turn = Joi.object({
  id: uuid.required(),
  text: Joi.string().trim().allow("").max(32000),
  documentIds: Joi.array().items(uuid).unique().max(32),
  language: Joi.string().valid("en", "ko", "tl"),
}).custom((v, h) => (v.text || v.documentIds?.length ? v : h.error("any.invalid")));
const filing = Joi.object({
  turnId: uuid.required(),
  destination: Joi.string().valid("current", "new", "existing", "unfiled").required(),
  caseId: uuid.when("destination", { is: "existing", then: Joi.required(), otherwise: Joi.forbidden() }),
});

router.get(
  "/cases/:caseId/intake-sources/:messageId",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    res.json(await caseConversationSource(scope(req), req.params.caseId, req.params.messageId));
  }),
);
router.get(
  "/cases/:caseId/intake-map",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    res.json(await caseIntakeMap(clientWorkspaceOf(req), req.params.caseId));
  }),
);
router.get(
  "/conversations",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    res.json(await listConversations(scope(req)));
  }),
);
router.post(
  "/conversations",
  requireClientIntake,
  limit,
  asyncHandler(async (req, res) => {
    const body = valid(Joi.object({ id: uuid.required(), caseId: uuid }), req.body);
    res.json(await openConversation(scope(req), body.id, body.caseId));
  }),
);
router.get(
  "/conversations/:id",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    res.json(await conversationState(scope(req), req.params.id, viewCase(req)));
  }),
);
router.post(
  "/conversations/:id/turns",
  requireClientIntake,
  consent,
  limit,
  asyncHandler(async (req, res) => {
    try {
      res.json(await sendConversationTurn(scope(req), req.params.id, valid(turn, req.body), viewCase(req)));
    } catch (err) {
      if (axios.isAxiosError(err) && (!err.response || err.response.status >= 500 || err.response.status === 429)) {
        throw new HttpError(
          "Intake is temporarily unavailable. Please try sending your message again.",
          503,
          "INTAKE_UNAVAILABLE",
        );
      }
      throw err;
    }
  }),
);
router.post(
  "/conversations/:id/filings",
  requireClientIntake,
  consent,
  limit,
  asyncHandler(async (req, res) => {
    const body = valid(filing, req.body);
    res.json(await chooseConversationCase(scope(req), req.params.id, body.turnId, body.destination, body.caseId, viewCase(req)));
  }),
);
router.patch(
  "/conversations/:id/messages/:messageId/draft",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    const { draft } = valid(Joi.object({ draft: Joi.string().allow("").max(64000).required() }), req.body);
    res.json(await editConversationDraft(scope(req), req.params.id, req.params.messageId, draft, viewCase(req)));
  }),
);
router.post(
  "/conversations/:id/uploads/presign",
  requireClientIntake,
  asyncHandler(async (req, res) => {
    const actor = scope(req);
    await ownConversation(actor, req.params.id);
    const file = valid(presignClientDocumentSchema, req.body);
    const signed = await DocumentSvc.presign(
      firmScope(actor.workspace.id),
      actor.userId,
      maskResidentNumbers(file.filename, actor.workspace.tenantCode),
      file.contentType,
      undefined,
      undefined,
      file.fileSize,
    );
    await prisma.clientConversationUpload.create({ data: { key: signed.key, conversationId: req.params.id } });
    res.json(signed);
  }),
);
router.post(
  "/conversations/:id/uploads/confirm",
  requireClientIntake,
  consent,
  asyncHandler(async (req, res) => {
    const actor = scope(req);
    const conversation = await ownConversation(actor, req.params.id);
    const { key, name, contentType, fileSize } = valid(
      Joi.object({
        key: Joi.string().max(1024).required(),
        name: Joi.string().max(1000).required(),
        contentType: Joi.string().required(),
        fileSize: Joi.number().integer().min(0).required(),
      }),
      req.body,
    );
    const receipt = () =>
      prisma.clientConversationUpload.findFirst({
        where: { key, conversationId: conversation.id },
        include: { document: { select: { id: true, name: true, ragStatus: true } } },
      });
    const upload = await receipt();
    if (!upload) throw new HttpError("Upload not found", 404);
    if (upload.document) {
      if (upload.document.ragStatus === "PENDING") DocumentExtractionQueue.enqueue(upload.document.id);
      res.json(upload.document);
      return;
    }
    try {
      const [doc] = await DocumentSvc.createMany(
        firmScope(actor.workspace.id),
        actor.userId,
        [{ key, name: maskResidentNumbers(name, actor.workspace.tenantCode), contentType, fileSize }],
        undefined,
        undefined,
        async (tx, docs) => {
          const set = await tx.clientConversationUpload.updateMany({
            where: { key, conversationId: conversation.id, documentId: null },
            data: { documentId: docs[0].id },
          });
          if (!set.count) throw new HttpError("Upload changed.", 409);
          await tx.clientConversation.update({ where: { id: conversation.id }, data: { revision: { increment: 1 } } });
        },
      );
      DocumentExtractionQueue.enqueue(doc.id);
      res.status(201).json({ id: doc.id, name: doc.name, ragStatus: doc.ragStatus });
    } catch (err) {
      const saved = (await receipt())?.document;
      if (!saved) throw err;
      if (saved.ragStatus === "PENDING") DocumentExtractionQueue.enqueue(saved.id);
      res.json(saved);
    }
  }),
);
export default router;
