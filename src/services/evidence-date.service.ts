import prisma from "../lib/prisma";
import { assertClientAiOpen } from "../constants/client-sites.constants";
import type { ClientWorkspace } from "./client-case.service";
import ConsentSvc from "./consent.service";
import { getObjectBuffer, getObjectSize } from "../utils/s3";
import { extractLocalEvidenceText } from "../utils/document-text-extraction";
import { encryptField, openField } from "../utils/field-crypto";

export interface EvidenceDate {
  date: string;
  purpose: string;
}
const field = "DocumentUploadGrant.pendingDateSuggestion";
const months = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const monthPart = months
  .map((m) => `${m.slice(0, 3)}(?:${m.slice(3)})?`)
  .join("|");
const namedDay = new RegExp(
  `\\b(\\d{1,2})\\s+(${monthPart})\\s+(\\d{4})\\b|\\b(${monthPart})\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`,
  "gi",
);
export function realDay(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const day = new Date(`${value}T00:00:00Z`);
  return (
    Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === value
  );
}
/** At most this many dates are offered from one file: a long log mustn't flood the page. */
export const MAX_EVIDENCE_DATES = 10;

/** The most a date's description keeps. */
const PURPOSE_MAX_CHARS = 180;

/** The dates found in a waiting file, in its order. Stored as the first one with all of them in
 * `all` when there are several; one alone is stored as itself (as before several were offered). */
export function openSuggestions(stored?: string | null): EvidenceDate[] {
  const plain = stored && openField(stored, field);
  if (!plain) return [];
  const { all, ...first } = JSON.parse(plain) as EvidenceDate & { all?: EvidenceDate[] };
  return all ?? [first];
}
/** `dateSuggestion` is for apps that show one date only: a file with several has none there. */
export function dateSuggestionFields(stored?: string | null) {
  const dateSuggestions = openSuggestions(stored);
  return { dateSuggestion: dateSuggestions.length === 1 ? dateSuggestions[0] : null, dateSuggestions };
}

/** Each day a text names, once, with what its line says about it. A date that could be read two
 * ways (06/12/2026), isn't a real day, or says nothing about what happened is left out. */
export function detectEvidenceDates(text: string): EvidenceDate[] {
  const dates = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // Numeric day/month order needs human interpretation.
    if (/\b\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b/.test(line)) continue;
    const found = [
      ...line.matchAll(
        /\b(\d{4})-(\d{2})-(\d{2})\b|(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/g,
      ),
    ].map((m) => ({ at: m.index, day: [m[1] ?? m[4], m[2] ?? m[5], m[3] ?? m[6]], matched: m[0] }));
    for (const m of line.matchAll(namedDay)) {
      const month = months.findIndex((v) =>
        v.startsWith((m[2] ?? m[4]).toLowerCase()),
      );
      found.push({ at: m.index, day: [m[3] ?? m[6], String(month + 1), m[1] ?? m[5]], matched: m[0] });
    }
    for (const { at = 0, day: [year, month, day], matched } of found.sort((a, b) => (a.at ?? 0) - (b.at ?? 0))) {
      const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
      if (!realDay(date) || dates.has(date)) continue;
      // A long line (a paragraph, or a page read as one) keeps only the whole words around the date.
      const side = line.length > PURPOSE_MAX_CHARS + matched.length ? PURPOSE_MAX_CHARS / 2 : line.length;
      let before = line.slice(Math.max(0, at - side), at);
      let after = line.slice(at + matched.length, at + matched.length + side);
      if (at > side) before = before.replace(/^\S*/, "");
      if (at + matched.length + side < line.length) after = after.replace(/\S*$/, "");
      const purpose = (before + after)
        .replace(/\s+/g, " ")
        .replace(/^[\s,.:;–—-]+|[\s,.:;–—-]+$/g, "")
        .trim();
      if (purpose) dates.set(date, purpose.slice(0, PURPOSE_MAX_CHARS));
      if (dates.size === MAX_EVIDENCE_DATES) return [...dates].map(([date, purpose]) => ({ date, purpose }));
    }
  }
  return [...dates].map(([date, purpose]) => ({ date, purpose }));
}
export async function suggestEvidenceDate(
  workspace: ClientWorkspace,
  userId: string,
  caseId: string,
  grant: { key: string; filename: string; contentType: string },
) {
  try {
    assertClientAiOpen(workspace.tenantCode);
    if (!(await ConsentSvc.mayRunAi(userId))) return;
    const where = {
      key: grant.key,
      caseId,
      userId,
      cancelledAt: null,
      uploadedAt: { not: null },
      expiresAt: { gt: new Date() },
    };
    const claimed = await prisma.documentUploadGrant.updateMany({
      where: { ...where, dateReviewStartedAt: null },
      data: { dateReviewStartedAt: new Date() },
    });
    if (!claimed.count) return;
    const bytes = await getObjectSize(grant.key);
    if (!bytes || bytes > 12 * 1024 * 1024) return;
    const text = await extractLocalEvidenceText(
      await getObjectBuffer(grant.key),
      grant.contentType,
      grant.filename,
    );
    const found = detectEvidenceDates(text);
    const result = found.length > 1 ? { ...found[0], all: found } : found[0];
    if (result && (await ConsentSvc.mayRunAi(userId)))
      await prisma.documentUploadGrant.updateMany({
        where,
        data: {
          pendingDateSuggestion: encryptField(JSON.stringify(result), field),
        },
      });
  } catch {
    /* Optional enrichment. The original draft remains available for confirmation. */
  }
}
