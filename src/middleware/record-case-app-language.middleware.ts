import type { NextFunction, Request, Response } from "express";
import { APP_LANGUAGE_HEADER, parseAppLanguage } from "../context/app-language";
import { clientWorkspaceOf } from "./require-client-account.middleware";
import ClientCaseRepo from "../repositories/client-case.repository";
import logger from "../utils/logger";

/** workspace + caseId -> the app language last written for it by this process, so repeat calls in the same
 * language cost no write. A miss (restart, another instance) only means one more no-op update. */
const recorded = new Map<string, string>();
const MAX_RECORDED = 5000;

/**
 * Client routes, as `router.param("caseId", ...)`: a change to a case made with X-App-Language keeps
 * that language on the case (Case.clientAppLanguage). The AI runs a change starts in the background
 * (a document read, the overview's key dates and findings) have no request, and so no app language,
 * of their own; they read this instead (krCaseAnalysisLanguage), so a KR case used in English gets
 * English titles (ilovelawyer-api#920). Reads (GET/HEAD) start no such run and are skipped. Never
 * fails the request: a write that fails only leaves the case's previous language in place.
 */
export default async function recordCaseAppLanguage(req: Request, _res: Response, next: NextFunction, caseId: string): Promise<void> {
  try {
    const language = parseAppLanguage(req.headers[APP_LANGUAGE_HEADER]);
    if (language && typeof caseId === "string" && caseId && req.method !== "GET" && req.method !== "HEAD") {
      const workspaceId = clientWorkspaceOf(req).id;
      const key = `${workspaceId}:${caseId}`;
      if (recorded.get(key) !== language) {
        await ClientCaseRepo.recordAppLanguage(caseId, workspaceId, language);
        if (recorded.size >= MAX_RECORDED) recorded.clear();
        recorded.set(key, language);
      }
    }
  } catch (err) {
    logger.warn("Client app language: couldn't keep it on the case", { err, caseId });
  }
  next();
}

/** Tests only. */
export function forgetRecordedAppLanguages(): void {
  recorded.clear();
}
