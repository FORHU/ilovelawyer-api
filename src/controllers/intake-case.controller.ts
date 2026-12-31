import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import prisma from "../lib/prisma";
import ClientCaseSvc, { type ClientCaseChanges } from "../services/client-case.service";
import HttpError from "../utils/http-error";
import { caseConversationSource } from "../services/client-conversation.service";
import { filedContent, storedScope } from "../utils/conversation-filing";
import { openIntakeMessage } from "../utils/intake-message-content";
import { updateIntakeCaseSchema } from "../validation/intake-case.validation";

function validate<T>(schema: ObjectSchema<T>, body: unknown): T {
  const { error, value } = schema.validate(body, { stripUnknown: true });
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** Older Interview tool calls may look up the outcome of an already filed user turn. */
export default class IntakeCaseCtrl {
  static async update(req: Request, res: Response) {
    const { userId, sourceMessageId } = validate<{ userId: string; sourceMessageId?: string } & ClientCaseChanges>(updateIntakeCaseSchema, req.body);
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, name: true, username: true } });
    if (user?.role !== "USER") {
      throw new HttpError("This is only available for client accounts", 403, "CLIENT_ACCOUNT_ONLY");
    }
    const workspace = await ClientCaseSvc.workspaceFor(userId, user.name || user.username);
    const caseId = req.params.caseId;
    const current = await ClientCaseSvc.get(workspace, caseId);
    if (!sourceMessageId) throw new HttpError("This interview update needs a filed client message.", 409, "INTAKE_SOURCE_REQUIRED");
    const source = await caseConversationSource({ workspace, userId }, caseId, sourceMessageId);
    const reviewed = await prisma.clientConversationTurn.findFirst({ where: { id: sourceMessageId, filedCaseId: caseId, filing: { in: ["filed", "filed-new"] },
      conversation: { organizationId: workspace.id, userId } }, select: { text: true, documentIds: true, filingScope: true } });
    const text = reviewed && openIntakeMessage({ content: reviewed.text })?.content;
    const scope = reviewed && typeof text === "string" ? storedScope(reviewed.filingScope, text, reviewed.documentIds) : null;
    if (!scope || filedContent(text!, scope) !== source.text || JSON.stringify(scope.documentIds) !== JSON.stringify(source.documentIds)) {
      throw new HttpError("This older source has not completed filing review.", 409, "INTAKE_SOURCE_REQUIRED");
    }
    res.status(200).json({ ...current, sourceMessageId, outcome: "already_reviewed" });
  }
}
