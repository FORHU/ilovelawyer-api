import { Request, Response } from "express";
import Joi from "joi";
import { workspaceOf } from "../utils/workspace";
import HttpError from "../utils/http-error";
import SavedPromptSvc, { SAVED_PROMPT_BODY_MAX, SAVED_PROMPT_TITLE_MAX } from "../services/saved-prompt.service";

const scope = Joi.string().valid("PERSONAL", "FIRM");
const use = Joi.string().valid("CHAT", "DRAFT");
const listSchema = Joi.object({
  use: use.optional(),
  area: Joi.string().max(60).optional(),
  q: Joi.string().trim().max(200).allow("").optional(),
  archived: Joi.boolean().optional(),
});
const createSchema = Joi.object({
  title: Joi.string().trim().min(1).max(SAVED_PROMPT_TITLE_MAX).required(),
  body: Joi.string().trim().min(1).max(SAVED_PROMPT_BODY_MAX).required(),
  scope: scope.optional(),
  area: Joi.string().trim().max(60).allow(null, "").optional(),
  use: use.optional(),
  templateKey: Joi.string().trim().max(100).allow(null).optional(),
});
const updateSchema = Joi.object({
  title: Joi.string().trim().min(1).max(SAVED_PROMPT_TITLE_MAX).optional(),
  body: Joi.string().trim().min(1).max(SAVED_PROMPT_BODY_MAX).optional(),
  scope: scope.optional(),
  area: Joi.string().trim().max(60).allow(null, "").optional(),
  use: use.optional(),
  templateKey: Joi.string().trim().max(100).allow(null).optional(),
}).min(1);

function validate<T>(schema: Joi.ObjectSchema, input: unknown): T {
  const { error, value } = schema.validate(input ?? {});
  if (error) throw new HttpError(error.message, 400);
  return value as T;
}

/** /api/saved-prompts: a lawyer's own prompts and their firm's (PH lawyer features plan, feature 15). */
export default class SavedPromptCtrl {
  static async list(req: Request, res: Response) {
    const filter = validate<Parameters<typeof SavedPromptSvc.list>[1]>(listSchema, req.query);
    if (filter && !filter.q) delete filter.q;
    return res.status(200).json(await SavedPromptSvc.list(workspaceOf(req), filter));
  }

  static async create(req: Request, res: Response) {
    return res.status(201).json(await SavedPromptSvc.create(workspaceOf(req), validate(createSchema, req.body)));
  }

  static async update(req: Request, res: Response) {
    return res.status(200).json(await SavedPromptSvc.update(workspaceOf(req), req.params.id, validate(updateSchema, req.body)));
  }

  static async archive(req: Request, res: Response) {
    return res.status(200).json(await SavedPromptSvc.archive(workspaceOf(req), req.params.id));
  }
}
