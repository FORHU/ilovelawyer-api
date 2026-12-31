import express from "express";
import asyncHandler from "../utils/async-handler";
import validSession from "../middleware/valid-session.middleware";
import requireLawyer from "../middleware/require-lawyer.middleware";
import { resolveOrganizationAllowingGuests } from "../middleware/resolve-organization.middleware";
import { guestItemNeedsCase, guestListNeedsCase } from "../middleware/guest-case-items.middleware";
import prisma from "../lib/prisma";
import FolderCtrl from "../controllers/folder.controller";

const router = express.Router();

// Like /documents: a guest of a shared portfolio case may read its folders, nothing else.
router.use(validSession, asyncHandler(requireLawyer), asyncHandler(resolveOrganizationAllowingGuests));
router.param(
  "id",
  guestItemNeedsCase((id) => prisma.folder.findUnique({ where: { id }, select: { caseId: true } })),
);

router.get("/", guestListNeedsCase, asyncHandler(FolderCtrl.list));
router.get("/archived", guestListNeedsCase, asyncHandler(FolderCtrl.listArchived));
router.post("/", asyncHandler(FolderCtrl.create));
router.post("/tree", asyncHandler(FolderCtrl.createTree));
router.get("/:id/path", asyncHandler(FolderCtrl.path));
router.patch("/:id", asyncHandler(FolderCtrl.update));
router.delete("/:id", asyncHandler(FolderCtrl.delete));
router.post("/:id/archive", asyncHandler(FolderCtrl.archive));
router.post("/:id/unarchive", asyncHandler(FolderCtrl.unarchive));

export default router;
