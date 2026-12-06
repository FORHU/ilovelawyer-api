import type { Request } from "express";
import { isTenantCode, type TenantCode } from "../types/tenant-code";
import HttpError from "./http-error";

/** Market selection is only a request hint. The account and workspace are checked separately. */
export function nativeClientTenant(req: Request): TenantCode {
  const code = req.headers["x-client-tenant"];
  if (req.headers.origin !== undefined || req.headers.referer !== undefined || req.headers["sec-fetch-mode"] !== undefined) {
    throw new HttpError("Use the browser sign-in flow", 403);
  }
  if (req.headers["x-client-app"] !== "user" || !isTenantCode(code)) {
    throw new HttpError("A valid client tenant is required", 400);
  }
  return code;
}
