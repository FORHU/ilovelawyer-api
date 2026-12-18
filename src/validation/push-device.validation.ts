import Joi from "joi";

export const registerPushDeviceSchema = Joi.object({
  installationId: Joi.string().guid().required(),
  // FCM tokens are opaque and about 150-250 characters today; leave room without accepting a blob.
  token: Joi.string().trim().min(20).max(4096).required(),
  platform: Joi.string().valid("ANDROID", "IOS").required(),
  locale: Joi.string().valid("ko", "en").optional(),
  appVersion: Joi.string().trim().max(32).optional(),
});

export const pushInstallationIdSchema = Joi.string().guid();
