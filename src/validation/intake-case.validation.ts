import Joi from "joi";
import { updateClientCaseSchema } from "./client-case.validation";
import { UK_JURISDICTIONS } from "./case.validation";

/** Legacy tool proposals must identify a filed source. Case metadata comes from its reviewed outcome. */
export const updateIntakeCaseSchema = updateClientCaseSchema
  .keys({
    userId: Joi.string().required(),
    sourceMessageId: Joi.string().uuid(),
    area: Joi.forbidden(),
    ukJurisdiction: Joi.string()
      .valid(...UK_JURISDICTIONS)
      .empty(null),
    outsideUk: Joi.boolean(),
  })
  .or("title", "areas", "ukJurisdiction", "outsideUk", "where", "side", "others", "notes");
