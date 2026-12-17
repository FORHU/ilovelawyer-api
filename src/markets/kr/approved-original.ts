import type { Request, Response } from "express";
import { pipeline } from "node:stream/promises";
import prisma from "../../lib/prisma";
import { assertCaseFilingReviewed } from "../../services/client-filing-audit.service";
import AuthSvc from "../../services/auth.service";
import PlanGateSvc from "../../services/plan-gate.service";
import LawyerAddendumSvc from "../../services/lawyer-addendum.service";
import SecurityAuditSvc from "../../services/security-audit.service";
import CaseAccess from "../../utils/case-access";
import { contentDisposition } from "../../utils/content-disposition";
import HttpError from "../../utils/http-error";
import { REFRESH_TOKEN_COOKIE } from "../../utils/refreshTokenCookie";
import { getOriginalStream } from "../../utils/s3";
import { resolveTenantCodeFromRequest } from "../../utils/tenant-host";
import { KR_CONSULTATION_VERSION } from "./consultation";
import { caseScope, scopeWhere } from "../../utils/workspace";

/** Same-origin preview, download and media seeking use the existing /api/auth session cookie.
 * A copied URL conveys no access. The API streams bytes without disclosing an S3 capability. */
export async function streamApprovedOriginal(req: Request, res: Response) {
  const cookie = req.cookies?.[REFRESH_TOKEN_COOKIE];
  if (!cookie) throw new HttpError("Sign in to open this document", 401);
  const { userId } = await AuthSvc.currentBrowserSession(cookie, resolveTenantCodeFromRequest(req));
  await PlanGateSvc.assertOpenForRequest(userId);
  await LawyerAddendumSvc.assertAccepted(userId);
  const { caseId, documentId } = req.params;
  const owned = await CaseAccess.loadAccessibleCase(caseId, userId);
  if (owned.copiedFromCaseId) await assertCaseFilingReviewed(owned.copiedFromCaseId);
  const [mapping, doc] = await Promise.all([
    prisma.approvedHandoffTransfer.findFirst({
      where: { caseId, destinationId: documentId, status: "AVAILABLE" },
      select: { id: true },
    }),
    prisma.document.findFirst({
      where: { caseId, id: documentId, status: "ACTIVE", ...scopeWhere(caseScope(owned)) },
      include: { file: true },
    }),
  ]);
  const file = doc?.file;
  const mapped = !!mapping && file?.s3Key?.startsWith(`documents/cases/${caseId}/approved/`);
  const historical =
    !mapped &&
    owned.copiedFromCaseId &&
    doc?.copiedFromId &&
    doc.ragStatus !== "FAILED" &&
    !(await prisma.approvedHandoff.findUnique({ where: { caseId }, select: { caseId: true } })) &&
    (await prisma.clientRequestClaim.findFirst({
      where: {
        lawyerCaseId: caseId,
        lawyerId: owned.userId!,
        request: { caseId: owned.copiedFromCaseId, consentVersion: KR_CONSULTATION_VERSION, disclosure: null },
      },
      select: { id: true },
    }));
  if ((!mapped && !historical) || !doc || !file?.s3Key || file.deletedAt || file.fileStatus === "FOR_DELETION")
    throw new HttpError("Document not found", 404);
  const range = req.headers.range;
  if (range && !/^bytes=(?:\d+-\d*|-\d+)$/.test(range)) throw new HttpError("Invalid byte range", 416);
  const stream = await getOriginalStream(file.s3Key, range).catch((error) => {
    if (error?.$metadata?.httpStatusCode === 416) throw new HttpError("Range not satisfiable", 416);
    if (error?.$metadata?.httpStatusCode === 404) throw new HttpError("Document not found", 404);
    throw error;
  });
  await SecurityAuditSvc.record({
    action: "file.accessed",
    actorId: userId,
    organizationId: owned.organizationId,
    targetType: "document",
    targetId: documentId,
    caseId,
    payload: { via: "approved_handoff" },
  });
  const mime = doc.mimeType ?? "application/octet-stream";
  const safeInline = /^(?:application\/pdf|image\/(?:png|jpeg|webp|gif|heic)|audio\/[\w.+-]+|video\/[\w.+-]+|text\/plain)$/i.test(
    mime,
  );
  const disposition = contentDisposition(file.filename ?? doc.name);
  res.status(stream.range ? 206 : 200).set({
    "Cache-Control": "private, no-store",
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Content-Type": mime,
    "Content-Disposition": safeInline && req.query.download !== "1" ? disposition.replace(/^attachment/, "inline") : disposition,
  });
  if (stream.length !== undefined) res.setHeader("Content-Length", String(stream.length));
  if (stream.range) res.setHeader("Content-Range", stream.range);
  if (req.method === "HEAD") {
    stream.body.destroy();
    res.end();
    return;
  }
  await pipeline(stream.body, res);
}
