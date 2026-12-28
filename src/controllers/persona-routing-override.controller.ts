import { Request, Response } from "express";
import { DeepSeekBlockedError } from "../constants/ai-model-policy.constants";
import PersonaRoutingOverrideSvc, { ManualPinRequiredError } from "../services/persona-routing-override.service";
import { updatePersonaRoutingOverrideSchema } from "../validation/persona-routing-override.validation";
import HttpError from "../utils/http-error";
import { supportTenant } from "../lib/support-tenant";

// "auto" (the generic fallback persona for untagged chat) is not a real, tenant-specific persona
// an admin should be managing here -- it was only ever offered by a since-reverted misreading.
const sitePersonas = {
  KR: ["intake_kr", "legal_kr"],
  PH: ["intake_ph", "legal"],
  UK: ["intake", "legal_uk"],
};

export default class PersonaRoutingOverrideCtrl {
  /** GET /api/admin/persona-routing — the settings page's list (requireAdmin). */
  static async listForAdmin(_req: Request, res: Response) {
    const overrides = await PersonaRoutingOverrideSvc.listForAdmin();
    const site = supportTenant.getStore();
    if (site) {
      const availablePersonas = sitePersonas[site];
      return res.status(200).json({
        overrides: overrides.filter(override => availablePersonas.includes(override.persona)),
        availablePersonas,
      });
    }
    // Do not revive the legacy untagged-chat fallback in an unscoped admin response either.
    return res.status(200).json({ overrides: overrides.filter(override => override.persona !== "auto") });
  }

  /** PATCH /api/admin/persona-routing/:persona (requireAdmin). */
  static async update(req: Request, res: Response) {
    const { persona } = req.params;
    const site = supportTenant.getStore();
    if (site && !sitePersonas[site].includes(persona)) throw new HttpError("This persona is unavailable for the selected tenant", 400);
    const { error, value } = updatePersonaRoutingOverrideSchema.validate(req.body ?? {});
    if (error) throw new HttpError(error.message, 400);

    try {
      const updated = await PersonaRoutingOverrideSvc.update(persona, value, req.user.userId);
      return res.status(200).json({ override: updated });
    } catch (err) {
      if (err instanceof ManualPinRequiredError || err instanceof DeepSeekBlockedError) throw new HttpError(err.message, 400);
      throw err;
    }
  }

  /** GET /api/persona-routing — chat-wonder-v2-api's polling read (apiKeyMiddleware, no session). */
  static async listForChatWonder(req: Request, res: Response) {
    const overrides = await PersonaRoutingOverrideSvc.listForChatWonder();
    if (req.query.tenantScoped === "1") {
      const tenantOverrides = await PersonaRoutingOverrideSvc.listTenantsForChatWonder();
      return res.status(200).json({ overrides, tenantOverrides });
    }
    return res.status(200).json({ overrides });
  }
}
