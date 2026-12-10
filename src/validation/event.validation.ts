import Joi from "joi";
import HttpError from "../utils/http-error";

/** Said when a notify email isn't one. Joi's own wording names the internal field
 * (`"clientEmail" must be a valid email`), which would reach the person using the app. */
export const INVALID_EMAIL_MESSAGE = "Enter a valid email address, like name@example.com.";
export const INVALID_EMAIL_CODE = "INVALID_EMAIL";

const emailField = Joi.string()
  .email({ tlds: false })
  .allow("")
  .optional()
  .messages({ "string.email": INVALID_EMAIL_MESSAGE });

export const EVENT_TITLE_MAX_LENGTH = 50;

const titleField = Joi.string()
  .trim()
  .max(EVENT_TITLE_MAX_LENGTH)
  .messages({ "string.max": `Title must be ${EVENT_TITLE_MAX_LENGTH} characters or fewer.` });

export const createEventSchema = Joi.object({
  title: titleField.optional(),
  type: Joi.string().trim().optional(),
  date_time: Joi.date().iso().optional(),
  dateTime: Joi.date().iso().optional(),
  end_date_time: Joi.date().iso().optional(),
  endDateTime: Joi.date().iso().optional(),
  client_email: emailField,
  clientEmail: emailField,
  notes: Joi.string().allow("").optional(),
  status: Joi.string().optional(),
  google_link: Joi.string().uri().allow("").optional(),
  google_event_id: Joi.string().optional(),
  caseId: Joi.string().optional(),
  case_id: Joi.string().optional(),
  dateSource: Joi.string().optional(),
  date_source: Joi.string().optional(),
  reminderLeadMinutes: Joi.number().integer().positive().optional(),
  reminder_lead_minutes: Joi.number().integer().positive().optional(),
})
  .or("date_time", "dateTime")
  .messages({ "object.missing": '"date_time" (or "dateTime") is required' });

export const updateEventSchema = Joi.object({
  title: titleField.optional(),
  type: Joi.string().trim().optional(),
  date_time: Joi.date().iso().optional(),
  dateTime: Joi.date().iso().optional(),
  end_date_time: Joi.date().iso().allow(null).optional(),
  endDateTime: Joi.date().iso().allow(null).optional(),
  client_email: emailField,
  clientEmail: emailField,
  notes: Joi.string().allow("").optional(),
  status: Joi.string().optional(),
  google_link: Joi.string().uri().allow("").optional(),
  google_event_id: Joi.string().optional(),
  caseId: Joi.string().allow(null).optional(),
  case_id: Joi.string().allow(null).optional(),
  dateSource: Joi.string().optional(),
  date_source: Joi.string().optional(),
  reminderLeadMinutes: Joi.number().integer().positive().allow(null).optional(),
  reminder_lead_minutes: Joi.number().integer().positive().allow(null).optional(),
  last_reminder_sent_at: Joi.date().iso().optional(),
  lawyer_acknowledged_at: Joi.date().iso().optional(),
}).min(1);

export const updateEventByGoogleIdSchema = Joi.object({
  status: Joi.string().optional(),
  google_link: Joi.string().uri().allow("").optional(),
  title: titleField.optional(),
  type: Joi.string().trim().optional(),
  date_time: Joi.date().iso().optional(),
  dateTime: Joi.date().iso().optional(),
  client_email: emailField,
  clientEmail: emailField,
  notes: Joi.string().allow("").optional(),
}).min(1);

/** The 400 for a body an event schema refused. A bad notify email carries INVALID_EMAIL so a client
 * can point at that field without parsing Joi's text; everything else keeps Joi's message. */
export function eventValidationError(error: Joi.ValidationError): HttpError {
  if (error.details[0]?.type === "string.email") return new HttpError(error.message, 400, INVALID_EMAIL_CODE);
  return new HttpError(error.message, 400);
}
