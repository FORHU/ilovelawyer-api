import { Router } from "express";
import type { Request } from "express";
import { adminTenantContext, getAdminTenant } from "../context/admin-tenant";
import prisma from "../lib/prisma";
import TenantRepo from "../repositories/tenant.repository";
import { isTenantCode } from "../types/tenant-code";
import HttpError from "../utils/http-error";
import asyncHandler from "../utils/async-handler";

export const enterAdminTenant = asyncHandler(async (req, _res, next) => {
  const code = req.params.code;
  if (!isTenantCode(code)) throw new HttpError("Unknown tenant", 404);
  const id = await TenantRepo.findIdByCode(code);
  if (!id) throw new HttpError("Unknown tenant", 404);
  for (const value of [req.query.site, req.query.tenant, req.query.country, req.body?.country]) {
    if (value !== undefined && value !== code) throw new HttpError("Tenant conflicts with the selected market", 400);
  }
  adminTenantContext.run({ id, code }, next);
});

/** Resolve ID-only action routes against their own resource before starting their handlers. */
async function assertTarget(req: Request, id: string, param: string) {
  const tenant = getAdminTenant();
  if (!tenant) return;
  const path = String(req.route.path);
  const owned = { id, tenantId: tenant.id };
  let record: unknown;
  if (param === "code") record = id === tenant.code;
  else if (path.startsWith("/users/")) {
    record = await prisma.user.findFirst({ where: { ...owned, role: { not: "ADMIN" } }, select: { id: true } });
    if (record && !path.endsWith("/export") && await prisma.organizationMember.findFirst({
      where: { userId: id, organization: { tenantId: { not: tenant.id } } }, select: { id: true },
    })) throw new HttpError("This action affects an organization in another tenant", 409);
  } else if (path.startsWith("/lawyer-invites/")) {
    record = await prisma.lawyerInvite.findFirst({ where: owned, select: { id: true } });
  } else if (path.startsWith("/lawyer-verifications/")) {
    record = await prisma.lawyerClientProfile.findFirst({ where: { userId: id, country: tenant.code }, select: { userId: true } });
  } else if (path.startsWith("/practice-areas/")) record = await prisma.practiceArea.findFirst({ where: { id, country: tenant.code }, select: { id: true } });
  else if (path.startsWith("/case-areas/")) record = await prisma.caseArea.findFirst({ where: { id, country: tenant.code }, select: { id: true } });
  else if (path.includes("/packs/") || param === "planId") record = await prisma.paymentPlan.findFirst({ where: owned, select: { id: true } });
  else if (path.includes("/client-promos/")) record = await prisma.clientPromo.findFirst({ where: owned, select: { id: true } });
  else if (path.startsWith("/billing/clients/")) record = await prisma.user.findFirst({
    where: { id, OR: [{ tenantId: tenant.id }, { clientPayments: { some: { tenantId: tenant.id } } }] }, select: { id: true },
  });
  else if (path.startsWith("/billing/")) record = await prisma.clientPayment.findFirst({ where: owned, select: { id: true } });
  else if (path.startsWith("/quotation-payments/")) record = await prisma.quotationPayment.findFirst({ where: owned, select: { id: true } });
  else if (path.startsWith("/charges/")) record = await prisma.organizationCharge.findFirst({ where: owned, select: { id: true } });
  else if (path.startsWith("/lawyer-exits/")) record = await prisma.lawyerExit.findFirst({ where: owned, select: { id: true } });
  if (!record) throw new HttpError("Record not found in selected tenant", 404);
}

export function registerTenantParams(router: Router) {
  router.use("/law", (_req, res, next) => {
    const market = getAdminTenant();
    if (market && market.code !== "PH") { res.sendStatus(404); return; }
    next();
  });
  for (const [path, key] of [
    ["/lawyer-verifications", "site"], ["/lawyer-invites", "site"], ["/practice-areas", "country"],
    ["/case-areas", "country"], ["/lawyer-subscriptions", "tenant"],
  ]) router.get(path, (req, _res, next) => {
    const tenant = getAdminTenant();
    if (tenant) req.query[key] = tenant.code;
    next();
  });
  for (const param of ["id", "userId", "code", "planId", "chargeId"])
    router.param(param, (req, _res, next, value) => { assertTarget(req, value, param).then(() => next(), next); });
}
