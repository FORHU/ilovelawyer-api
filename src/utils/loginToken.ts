import crypto from "crypto";
import jwt from "jsonwebtoken";
import {
    ACCESS_TOKEN_SECRET,
    ACCESS_TOKEN_EXPIRY,
    REFRESH_TOKEN_SECRET,
    REFRESH_TOKEN_EXPIRY_DAYS,
} from "../config";

import type { TenantCode } from "../types/tenant-code";

export default function loginToken(userId: string, remember = false, nativeTenant?: TenantCode) {
  const claims = nativeTenant ? { userId, nativeTenant } : { userId };
  const accessToken = jwt.sign(claims, ACCESS_TOKEN_SECRET, { expiresIn: nativeTenant ? "15m" : ACCESS_TOKEN_EXPIRY });
  // jti keeps the token unique even when two are issued for the same user within
  // the same second (jwt's iat has 1s resolution) — e.g. React Strict Mode's
  // double-invoked refresh effect, which otherwise collides on Session.refreshToken's
  // unique constraint.
  const refreshToken = jwt.sign({ ...claims, remember, jti: crypto.randomUUID() }, REFRESH_TOKEN_SECRET, {
    expiresIn: `${REFRESH_TOKEN_EXPIRY_DAYS}d`,
  });

  return { accessToken, refreshToken };
}
