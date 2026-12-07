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
export function openSuggestion(stored?: string | null): EvidenceDate | null {
  const plain = stored && openField(stored, field);
  return plain ? (JSON.parse(plain) as EvidenceDate) : null;
}
export function detectEvidenceDate(text: string): EvidenceDate | null {
  const dates = new Map<string, string>();
  // Numeric day/month order, missing years, and competing event dates need human interpretation.
  if (/\b\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{2,4}\b/.test(text)) return null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const found = [
      ...line.matchAll(
        /\b(\d{4})-(\d{2})-(\d{2})\b|(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일/g,
      ),
    ].map((m) => [m[1] ?? m[4], m[2] ?? m[5], m[3] ?? m[6], m[0]]);
    for (const m of line.matchAll(namedDay)) {
      const month = months.findIndex((v) =>
        v.startsWith((m[2] ?? m[4]).toLowerCase()),
      );
      found.push([m[3] ?? m[6], String(month + 1), m[1] ?? m[5], m[0]]);
    }
    for (const [year, month, day, matched] of found) {
      const date = `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
      if (!realDay(date)) return null;
      const purpose = line
        .replace(matched, "")
        .replace(/^[\s,.:;–—-]+|[\s,.:;–—-]+$/g, "")
        .trim();
      dates.set(date, dates.get(date) || purpose.slice(0, 180));
    }
  }
  const first = [...dates][0];
  return dates.size === 1 && first[1]
    ? { date: first[0], purpose: first[1] }
    : null;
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
    const result = detectEvidenceDate(text);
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
