import Joi from "joi";

export const CONTACT_NAME_MAX = 120;
export const CONTACT_FIRM_MAX = 160;
export const CONTACT_SUBJECT_MAX = 160;
export const CONTACT_MESSAGE_MAX = 5000;

/** The public contact form on the lawyer site's /contact page (POST /api/v1/contact). `website` is a
 * honeypot: hidden from people, so only a bot fills it in. */
export const contactMessageSchema = Joi.object({
  name: Joi.string().trim().min(1).max(CONTACT_NAME_MAX).required(),
  email: Joi.string().trim().email({ tlds: { allow: false } }).max(254).required(),
  firm: Joi.string().trim().allow("").max(CONTACT_FIRM_MAX).optional(),
  subject: Joi.string().trim().min(1).max(CONTACT_SUBJECT_MAX).required(),
  message: Joi.string().trim().min(1).max(CONTACT_MESSAGE_MAX).required(),
  website: Joi.string().allow("").max(200).optional(),
});
