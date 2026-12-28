import ClientPaymentRepo from "../repositories/client-payment.repository";
import HttpError from "../utils/http-error";

/** The tenant a client account belongs to (User.tenantId): whose settings apply to them. */
export async function clientTenantId(userId: string): Promise<string> {
  const tenantId = await ClientPaymentRepo.findTenantId(userId);
  if (!tenantId) throw new HttpError("This account isn't in a region, so it has no prices", 409, "CLIENT_TENANT_MISSING");
  return tenantId;
}
