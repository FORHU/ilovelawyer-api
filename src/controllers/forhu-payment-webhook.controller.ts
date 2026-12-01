import { Request, Response } from "express";
import StripeWebhookSvc from "../services/stripe-webhook.service";
import { forhuPaymentTransport, verifyForhuSignature, type ForhuEvent } from "../payments/forhu-payment";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";

/**
 * POST /api/webhooks/forhu-payment, called by forhu-payment only, and the only way Stripe's events
 * reach this API. It delivers the events of every Stripe account ilovelawyer has there (the uk, kr
 * and ph tenants), each wrapped with the account it came from and signed with
 * FORHU_PAYMENT_CALLBACK_SECRET.
 *
 * Mounted in app.ts with express.raw(): the signature is over the exact bytes sent. Once verified, an
 * account's own events (source "platform") go to StripeWebhookSvc.handle, and its connected accounts'
 * (source "connect": lawyers' payout accounts) to StripeWebhookSvc.handleConnect; both dedupe on the
 * Stripe event id. A 2xx tells forhu-payment it's delivered; an error (500) makes it retry with
 * backoff, which is safe because handling is idempotent.
 */
export default class ForhuPaymentWebhookCtrl {
  static async handle(req: Request, res: Response) {
    if (!Buffer.isBuffer(req.body)) {
      throw new HttpError("Webhook body wasn't read raw; check the mount order in app.ts", 500, "FORHU_WEBHOOK_MISCONFIGURED");
    }
    const secret = forhuPaymentTransport.callbackSecret;
    if (!secret) throw new HttpError("forhu-payment events aren't configured on this server", 500, "FORHU_PAYMENT_NOT_CONFIGURED");

    const raw = req.body.toString("utf8");
    if (!verifyForhuSignature(raw, req.header("forhu-signature"), secret)) {
      throw new HttpError("Invalid Forhu-Signature", 400, "FORHU_SIGNATURE_INVALID");
    }

    let event: ForhuEvent;
    try {
      event = JSON.parse(raw);
    } catch {
      throw new HttpError("Body isn't valid JSON", 400, "INVALID_FORHU_EVENT");
    }
    if (event?.object !== "forhu.event" || typeof event.stripe_event?.id !== "string") {
      throw new HttpError("Not a forhu-payment event", 400, "INVALID_FORHU_EVENT");
    }
    if (event.source !== "platform" && event.source !== "connect") {
      throw new HttpError(`Unknown event source "${String(event.source)}"`, 400, "INVALID_FORHU_EVENT");
    }

    const { duplicate } =
      event.source === "connect" ? await StripeWebhookSvc.handleConnect(event.stripe_event) : await StripeWebhookSvc.handle(event.stripe_event);
    logger.info("forhu-payment event handled", {
      deliveryId: event.delivery_id,
      tenant: event.tenant,
      source: event.source,
      eventId: event.stripe_event.id,
      type: event.stripe_event.type,
      duplicate,
    });
    res.status(200).json({ received: true, duplicate });
  }
}
