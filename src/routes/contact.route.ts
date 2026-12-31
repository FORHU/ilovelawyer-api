import express from "express";
import rateLimit from "express-rate-limit";
import asyncHandler from "../utils/async-handler";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { validateInput } from "../utils/validate-input";
import { resolveTenantCodeFromRequest } from "../utils/tenant-host";
import { contactMessageSchema } from "../validation/contact.validation";
import { sendContactMessage, type ContactMessage } from "../services/contact.service";

const router = express.Router();

// Public (no account needed), so it's limited per address: enough for a person who retries, too few
// to use the inbox as a relay.
const contactLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  standardHeaders: true,
  legacyHeaders: false,
  message: { message: "You've sent several messages just now. Please try again later, or email ilovelawyer@forhu.ai." },
});

/** The lawyer site's contact form: emails the message to the ilovelawyer inbox (sendContactMessage). */
router.post(
  "/",
  contactLimiter,
  asyncHandler(async (req, res) => {
    const input = validateInput<ContactMessage>(contactMessageSchema, req.body);
    try {
      await sendContactMessage(input, resolveTenantCodeFromRequest(req));
    } catch (err) {
      logger.error("Contact form: sending failed", { err });
      throw new HttpError("We couldn't send your message just now. Please try again, or email ilovelawyer@forhu.ai.", 502, "CONTACT_SEND_FAILED");
    }
    // The same answer when the honeypot dropped it: a bot learns nothing.
    res.status(202).json({ message: "Thanks. We'll reply by email." });
  }),
);

export default router;
