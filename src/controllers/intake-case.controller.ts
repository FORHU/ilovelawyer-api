import { Request, Response } from "express";
import type { ObjectSchema } from "joi";
import prisma from "../lib/prisma";
import ClientCaseSvc, { type ClientCaseChanges } from "../services/client-case.service";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { updateIntakeCaseSchema } from "../validation/intake-case.validation";

function validate<T>(schema: ObjectSchema<T>, body: unknown): T {
  const { error, value } = schema.validate(body, { stripUnknown: true });
  if (error) throw new HttpError(error.message, 400);
  return value;
}

/** Chat Wonder's create_case intake tool calls this to write the real case details it drafted from
 * the interview onto a case that already exists. Service-to-service: no user session, so the
 * client's userId travels in the body and apiKeyMiddleware (not a session) guards the route. */
export default class IntakeCaseCtrl {
  static async update(req: Request, res: Response) {
    const { userId, ...rest } = validate<{ userId: string } & ClientCaseChanges>(updateIntakeCaseSchema, req.body);
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { role: true, name: true, username: true } });
    if (user?.role !== "USER") {
      throw new HttpError("This is only available for client accounts", 403, "CLIENT_ACCOUNT_ONLY");
    }
    const workspace = await ClientCaseSvc.workspaceFor(userId, user.name || user.username);
    // The UK's place fields mean nothing on another site's case (a KR case has only `where`). The
    // KR intake persona is told never to send them, but a model slip must not write a UK region
    // onto a Korean case, so they're dropped here rather than trusted.
    if (workspace.tenantCode !== "UK") {
      delete rest.ukJurisdiction;
      delete rest.outsideUk;
    }
    // "Outside the UK" is no longer offered (ClientCaseSvc refuses it), so the AI's is dropped and the
    // place stays not known yet; the rest of what it drafted is still saved.
    if (rest.outsideUk === true) {
      delete rest.outsideUk;
      logger.info("Intake case: dropped outsideUk from chat-wonder", { caseId: req.params.caseId, userId });
    }
    if (!Object.keys(rest).length) {
      res.status(200).json(await ClientCaseSvc.get(workspace, req.params.caseId));
      return;
    }
    const result = await ClientCaseSvc.update(workspace, userId, req.params.caseId, rest, { intakeTool: true });
    logger.info("Intake case: chat-wonder update applied", { caseId: req.params.caseId, userId, fields: Object.keys(rest) });
    res.status(200).json(result);
  }
}
