import Joi from "joi";
export interface Link {
  kind: "DOCUMENT" | "REFERENCE";
  itemId: string;
}
export interface EventFields {
  title: string;
  explanation: string | null;
  people: string[];
  date: string | null;
  datePrecision: "DAY" | "MONTH" | "YEAR" | "UNKNOWN";
  approximate: boolean;
  disputed: boolean;
  links: Link[];
}
export type EventView = EventFields & {
  id: string;
  origin: "CLIENT" | "STORED" | "INTAKE";
  intakeItemId: string | null;
  revision: number;
};
function validDate(input: EventFields, helpers: Joi.CustomHelpers) {
  const { date, datePrecision } = input;
  if (datePrecision === "UNKNOWN") return date === null ? input : helpers.error("any.invalid");
  if (!date) return helpers.error("any.invalid");
  const pattern = { YEAR: /^\d{4}$/, MONTH: /^\d{4}-(0[1-9]|1[0-2])$/, DAY: /^\d{4}-\d{2}-\d{2}$/ }[datePrecision];
  if (!pattern.test(date) || date.startsWith("0000")) return helpers.error("any.invalid");
  if (datePrecision === "DAY") {
    const instant = new Date(`${date}T00:00:00.000Z`);
    if (Number.isNaN(instant.getTime()) || instant.toISOString().slice(0, 10) !== date) return helpers.error("any.invalid");
  }
  return input;
}
const fields = {
  title: Joi.string().trim().max(500).required(),
  explanation: Joi.string().trim().max(5000).allow(null).required(),
  people: Joi.array().items(Joi.string().trim().max(200)).unique().max(100).required(),
  date: Joi.string().allow(null).required(),
  datePrecision: Joi.string().valid("DAY", "MONTH", "YEAR", "UNKNOWN").required(),
  approximate: Joi.boolean().strict().required(),
  disputed: Joi.boolean().strict().required(),
  links: Joi.array()
    .items(
      Joi.object({ kind: Joi.string().valid("DOCUMENT", "REFERENCE").required(), itemId: Joi.string().uuid().required() }),
    )
    .unique((a: Link, b: Link) => a.kind === b.kind && a.itemId === b.itemId)
    .max(1000)
    .required(),
};
export const addEvent = Joi.object({
  ...fields,
  id: Joi.string().uuid().required(),
  intakeItemId: Joi.string().max(128).allow(null),
}).custom(validDate);
export const editEvent = Joi.object({ ...fields, revision: Joi.number().integer().min(0).strict().required() }).custom(
  validDate,
);
