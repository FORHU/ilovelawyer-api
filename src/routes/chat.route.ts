import express from "express";
import asyncHandler from "../utils/async-handler";
import requireConsent from "../middleware/require-consent.middleware";
import { blockTrialWrites, trialMessageLimit } from "../middleware/trial.middleware";
import { consultationSpendLimit } from "../middleware/account-spend-limit.middleware";
import validSession from "../middleware/valid-session.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import { resolveOrganizationAllowingGuests } from "../middleware/resolve-organization.middleware";
import { consultationCaseOf, guestItemNeedsCase, guestListNeedsCase, guestRefused } from "../middleware/guest-case-items.middleware";
import ChatCtrl from "../controllers/chat.controller";
import InviteCtrl from "../controllers/invite.controller";
import ParticipantCtrl from "../controllers/participant.controller";

const router = express.Router();

// Allows guests: someone a portfolio case was shared with reads its consultations (never a
// standalone one, and never writes — see the middleware).
router.use(validSession, asyncHandler(requireLawyer), asyncHandler(resolveOrganizationAllowingGuests));
router.param("consultationId", guestItemNeedsCase(consultationCaseOf));
router.use("/invites", guestRefused);

router.get("/session", asyncHandler(ChatCtrl.getSession));
router.get("/consultations", guestListNeedsCase, asyncHandler(ChatCtrl.listConsultations));
router.post("/consultations", asyncHandler(ChatCtrl.createConsultation));
router.patch("/consultations/:consultationId", asyncHandler(ChatCtrl.renameConsultation));
router.post("/consultations/:consultationId/archive", asyncHandler(ChatCtrl.archiveConsultation));
router.post("/consultations/:consultationId/unarchive", asyncHandler(ChatCtrl.unarchiveConsultation));
router.delete("/consultations/:consultationId", asyncHandler(ChatCtrl.deleteConsultation));
router.get("/consultations/:consultationId/messages", asyncHandler(ChatCtrl.listMessages));
router.get("/consultations/:consultationId/related-cases", asyncHandler(ChatCtrl.getRelatedCases));
router.post("/consultations/:consultationId/relevant-chunks", blockTrialWrites, asyncHandler(ChatCtrl.relevantChunks));
router.post("/consultations/:consultationId/messages", asyncHandler(consultationSpendLimit), trialMessageLimit, requireConsent("AI_PROCESSING"), asyncHandler(ChatCtrl.sendMessage));
router.post("/consultations/:consultationId/messages/:messageId/cancel", asyncHandler(ChatCtrl.cancelMessage));
router.delete("/consultations/:consultationId/messages/:messageId", asyncHandler(ChatCtrl.deleteMessage));
router.post(
  "/consultations/:consultationId/messages/:messageId/audio-overview/audio",
  blockTrialWrites,
  asyncHandler(ChatCtrl.generateAudioOverviewAudio),
);
router.get(
  "/consultations/:consultationId/messages/:messageId/audio-overview/audio/poll",
  asyncHandler(ChatCtrl.pollAudioOverviewAudio),
);
// The confirm card a case chat reply carries when it offers a Terminal edit (ChatTerminalEditSvc).
router.post("/consultations/:consultationId/messages/:messageId/proposed-edit/apply", blockTrialWrites, asyncHandler(ChatCtrl.applyProposedEdit));
router.post("/consultations/:consultationId/messages/:messageId/proposed-edit/dismiss", blockTrialWrites, asyncHandler(ChatCtrl.dismissProposedEdit));
router.post("/consultations/:consultationId/messages/:messageId/proposed-edit/undo", blockTrialWrites, asyncHandler(ChatCtrl.undoProposedEdit));
router.post("/consultations/:consultationId/mind-map/expand", blockTrialWrites, asyncHandler(ChatCtrl.expandMindMapNode));
router.post("/consultations/:consultationId/mind-map/revert", asyncHandler(ChatCtrl.revertMindMap));
router.patch("/consultations/:consultationId/mind-map", asyncHandler(ChatCtrl.editMindMapNode));

// Invites
router.post("/consultations/:consultationId/invites", blockTrialWrites, asyncHandler(InviteCtrl.create));
router.get("/consultations/:consultationId/invites", asyncHandler(InviteCtrl.listByConsultation));
router.get("/invites/:id", asyncHandler(InviteCtrl.getById));
router.post("/invites/:id/accept", asyncHandler(InviteCtrl.accept));
router.delete("/invites/:id", asyncHandler(InviteCtrl.delete));

// Participants
router.get("/consultations/:consultationId/participants", asyncHandler(ParticipantCtrl.list));
router.delete("/consultations/:consultationId/participants/:userId", asyncHandler(ParticipantCtrl.remove));

export default router;
