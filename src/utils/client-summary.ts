import type { CaseIntake } from "../types/client-intake";
import { openIntakeField, sealIntakeField } from "./intake-field-crypto";

/** The case summary in the client's own words (B2): sealed as the intake's other client text is. */
export const CLIENT_SUMMARY = "CaseClientIntake.clientSummary";
export const CLIENT_SUMMARY_MAX_LENGTH = 2000;

export const sealClientSummary = (plain: string): string => sealIntakeField(plain, CLIENT_SUMMARY, true) as string;
export const openClientSummary = (stored: string | null | undefined): string | null =>
  stored ? (openIntakeField(stored, CLIENT_SUMMARY) ?? null) : null;

type Stored = { clientSummary?: string | null; clientSummaryAt?: Date | null; generatedAt?: Date | null } | null | undefined;

/**
 * The intake with the client's summary in place of the AI's, when they wrote one, and the AI's
 * kept beside it as `aiSummary`. `aiSummaryNewer`: the AI read the case again after the client's
 * edit, so its summary may have something theirs doesn't. Without one, `summaryBy` says the AI
 * wrote it (or null when there's no summary).
 */
export function withClientSummary<T extends Pick<CaseIntake, "summary">>(intake: T, stored: Stored): T & Pick<CaseIntake, "summaryBy" | "aiSummary" | "aiSummaryNewer"> {
  const own = openClientSummary(stored?.clientSummary);
  if (!own) return { ...intake, summaryBy: intake.summary ? "AI" : null };
  const newer = !!stored?.generatedAt && !!stored.clientSummaryAt && stored.generatedAt > stored.clientSummaryAt;
  return { ...intake, summary: own, summaryBy: "CLIENT", aiSummary: intake.summary, aiSummaryNewer: newer };
}
