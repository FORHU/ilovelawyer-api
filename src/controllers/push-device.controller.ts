import { Request, Response } from "express";
import { clientWorkspaceOf } from "../middleware/require-client-account.middleware";
import PushDeviceRepo from "../repositories/push-device.repository";
import PushPrefs, { pushPreferencesSchema } from "../services/push-preferences.service";
import HttpError from "../utils/http-error";
import { pushInstallationIdSchema, registerPushDeviceSchema } from "../validation/push-device.validation";

/** The client mobile app's push registration (/api/client/push-devices). Native sessions only: a
 * browser has no FCM token for this app, and the market is the one the session is bound to. */
export default class PushDeviceCtrl {
  static async register(req: Request, res: Response) {
    if (!req.user.nativeTenant) throw new HttpError("Push notifications are registered from the mobile app", 403, "NATIVE_SESSION_REQUIRED");
    const { error, value } = registerPushDeviceSchema.validate(req.body ?? {});
    if (error) throw new HttpError("Check the device details and try again.", 400);
    await PushDeviceRepo.register({
      ...value,
      userId: req.user.userId,
      tenantCode: clientWorkspaceOf(req).tenantCode,
    });
    return res.status(204).send();
  }

  static async remove(req: Request, res: Response) {
    const { error, value } = pushInstallationIdSchema.validate(req.params.installationId);
    if (error) throw new HttpError("Unknown device", 400);
    await PushDeviceRepo.remove(value, req.user.userId);
    return res.status(204).send();
  }

  /** Which kinds of push the client wants (GET/PUT /api/client/push-preferences). */
  static async preferences(req: Request, res: Response) {
    return res.set("Cache-Control", "private, no-store").json(await PushPrefs.get(req.user.userId));
  }

  static async savePreferences(req: Request, res: Response) {
    const { error, value } = pushPreferencesSchema.validate(req.body ?? {});
    if (error) throw new HttpError("Choose on or off for each kind of notification.", 400);
    return res.json(await PushPrefs.save(req.user.userId, value));
  }
}
