import express from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import Timeline from "../services/client-timeline.service";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import { addEvent, editEvent } from "../validation/client-timeline.validation";

const router = express.Router({ mergeParams: true });
router.get(
  "/",
  asyncHandler(async (req, res) => {
    res.json(await Timeline.list(clientWorkspaceOf(req), req.params.caseId));
  }),
);
router.post(
  "/",
  asyncHandler(async (req, res) => {
    const { error, value } = addEvent.validate(req.body);
    if (error) throw new HttpError("Invalid timeline event or date", 400);
    const { id, intakeItemId, ...fields } = value;
    res.status(201).json(await Timeline.add(clientWorkspaceOf(req), req.params.caseId, id, fields, intakeItemId));
  }),
);
router.patch(
  "/:eventId",
  asyncHandler(async (req, res) => {
    const { error, value } = editEvent.validate(req.body);
    if (error) throw new HttpError("Invalid timeline event or revision", 400);
    const { revision, ...fields } = value;
    res.json(await Timeline.edit(clientWorkspaceOf(req), req.params.caseId, req.params.eventId, revision, fields));
  }),
);
export default router;
