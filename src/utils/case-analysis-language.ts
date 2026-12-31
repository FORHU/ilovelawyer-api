import CaseRepo from "../repositories/case.repository";
import type { TenantCode } from "../types/tenant-code";
import { krAnalysisLocale } from "../legal/kr/prompts/output-language";
import { currentAppLanguage } from "../context/app-language";

/** Call after the case scope and tenant have been established server-side.
 * The app's language comes first (ilovelawyer-api#920, #963): the one sent with the request being
 * served (X-App-Language, on the client routes and the lawyer app's /my-cases routes), or carried by
 * the queued job that request started, else the one the client last had the app in on this
 * case (Case.clientAppLanguage, kept by the client routes), so a run started in the background
 * after a document is read still writes in the language the client reads the app in. A lawyer run
 * with no app language (an automatic one after an upload) keeps the case's own language. */
export async function krCaseAnalysisLanguage(caseId: string, tenantCode: TenantCode): Promise<"ko" | "en" | undefined> {
  if (tenantCode !== "KR") return undefined;
  // Only English or Korean: the KR app has no other language to write a case in.
  const requested = currentAppLanguage();
  if (requested === "en" || requested === "ko") return requested;
  const row = await CaseRepo.findLanguage(caseId);
  return krAnalysisLocale(row?.clientAppLanguage ?? row?.language);
}

/**
 * The language the decision records and reasoning explanation are written in — not the chat reply
 * language, which follows whatever language the user typed. The sender's UI language wins, since
 * that is the language they are reading the workspace in; failing that a KR case uses its own
 * language. Undefined leaves chat-wonder on reply_language, i.e. the previous behaviour.
 */
export async function resolveAnalysisLanguage(args: {
  uiLanguage?: string;
  caseId?: string;
  tenantCode: TenantCode;
}): Promise<string | undefined> {
  if (args.uiLanguage) return args.uiLanguage;
  if (!args.caseId) return undefined;
  return krCaseAnalysisLanguage(args.caseId, args.tenantCode).catch(() => undefined);
}

/**
 * The analysis language for a pane's own generation (witness scoring, case reconstruction, ...)
 * that is traced for the AI Reasoning pane. Such a run has no chat message, so no UI language
 * comes with it; a KR case falls back to its own language, as the rest of the KR workspace does.
 * chat-wonder writes the run's trace steps (and its "why this answer") in that language.
 * Undefined, never a throw: the trace just stays in chat-wonder's default.
 */
export async function traceRunAnalysisLanguage(
  run: { caseId: string } | undefined,
  tenantCode: TenantCode | undefined,
): Promise<string | undefined> {
  if (!run?.caseId || !tenantCode) return undefined;
  return krCaseAnalysisLanguage(run.caseId, tenantCode).catch(() => undefined);
}

/** Case.language to stamp on a brand-new case, by the creating workspace's tenant. Only KR needs
 * one: the column's own "en" default is otherwise correct for every other tenant, and krAnalysisLocale
 * would otherwise read that default "en" as an explicit choice of English rather than "unset". */
export function defaultCaseLanguage(tenantCode: TenantCode): string | undefined {
  return tenantCode === "KR" ? "ko" : undefined;
}
