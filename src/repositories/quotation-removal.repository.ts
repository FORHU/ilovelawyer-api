import type { Prisma } from "@prisma/client";
import prisma from "../lib/prisma";
import { CLAIM_HOLD_MS, afterClaimEnded, lockRouted } from "./client-request-claim.repository";
import { closeOpenQuotations } from "./quotation.repository";

/**
 * What the one-off "quotations are removed" job (QuotationRemovalSvc) reads and writes. It touches the
 * quotation, request and claim rows of a quote that is still DRAFT or SENT, and writes audit rows. It
 * never reads or writes a payment, refund, earning, wallet, withdrawal or Lawyer Exit row.
 */

type Tx = Prisma.TransactionClient;

/** Why the audit row says a quote was withdrawn (the reason the job gives). */
export const REMOVAL_REASON = "QUOTATIONS_REMOVED";
/** The case feed row the job writes, in the same transaction as the withdrawal. */
export const WITHDRAWN_ACTION = "client_request.quote_withdrawn";
/** One row per step of one notice: CLAIMED (about to send), then SENT, FAILED or SKIPPED (nobody to tell). */
export const NOTICE_ACTION = "client_request.quotation_removed_notice";

export type NoticeParty = "LAWYER" | "CLIENT";
export type NoticeState = "CLAIMED" | "SENT" | "FAILED" | "SKIPPED";
/** direct: the client chose this lawyer alone, who can still approve. broadcast: a request from before
 * direct-only, with several lawyers on it. */
export type RemovalKind = "direct" | "broadcast";

/** A quote the job would act on: DRAFT or SENT, on a request that is still ROUTED. */
export interface OpenQuote {
  id: string;
  status: "DRAFT" | "SENT";
  requestId: string;
  claimId: string;
  lawyerId: string;
  caseId: string;
  clientId: string;
  requestStatus: string;
  kind: RemovalKind;
  site: string;
}

/** What a withdrawal left behind, as its audit row records it (and the notices read back). */
export interface WithdrawnQuote {
  quotationId: string;
  requestId: string;
  claimId: string;
  caseId: string;
  lawyerId: string;
  clientId: string;
  kind: RemovalKind;
  /** direct only: the end of the lawyer's hold, when they can still approve. */
  holdEndsAt: string | null;
}

/** Rolls a withdrawal back: the quote or the request had moved on since it was read. */
class MovedOn extends Error {}

const noticeKey = (quotationId: string, party: NoticeParty) => `quotation-removed:${quotationId}:${party}`;

/** Where a notice stands from the steps recorded for it, whatever order they were written in (two rows
 * can share a millisecond): SENT once it has gone; CLAIMED while a claim has no outcome (a run died
 * between the claim and the send, so whether it went is unknown and it is never sent again); else
 * FAILED (every claim ended in a failure). Undefined with no steps. */
export function stateOf(steps: NoticeState[]): NoticeState | undefined {
  if (steps.length === 0) return undefined;
  if (steps.includes("SENT")) return "SENT";
  if (steps.includes("SKIPPED")) return "SKIPPED";
  const count = (s: NoticeState) => steps.filter((x) => x === s).length;
  return count("CLAIMED") > count("FAILED") ? "CLAIMED" : "FAILED";
}

export default class QuotationRemovalRepo {
  /** Every DRAFT or SENT quote after `after` (by id), `take` at a time. */
  static async findOpen(after: string | null, take: number): Promise<OpenQuote[]> {
    const rows = await prisma.quotation.findMany({
      where: { status: { in: ["DRAFT", "SENT"] }, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: "asc" },
      take,
      select: {
        id: true,
        status: true,
        requestId: true,
        claimId: true,
        lawyerId: true,
        request: {
          select: { caseId: true, clientId: true, status: true, requestedOnly: true, requestedLawyerId: true, client: { select: { tenant: { select: { code: true } } } } },
        },
      },
    });
    return rows.map((q) => ({
      id: q.id,
      status: q.status as "DRAFT" | "SENT",
      requestId: q.requestId,
      claimId: q.claimId,
      lawyerId: q.lawyerId,
      caseId: q.request.caseId,
      clientId: q.request.clientId,
      requestStatus: q.request.status,
      kind: q.request.requestedOnly && q.request.requestedLawyerId === q.lawyerId ? "direct" : "broadcast",
      site: q.request.client?.tenant?.code ?? "UK",
    }));
  }

  /**
   * Withdraws one quote, both or neither. The request row's lock comes first (REQUEST_ROW_FIRST) and
   * the quote's status is read again under it: a quote that moved on since the read is left alone
   * (returns null). Then:
   *  - a request sent to this lawyer alone (direct): the quote is WITHDRAWN and the lawyer's claim
   *    stays open with a fresh 24h hold (at least), its quote columns cleared, so the lawyer can
   *    still approve; with no pick-by date left on the request. If they don't, the lapse sweep ends
   *    the claim and the request expires, as any unanswered request does.
   *  - any other (broadcast): the quote is WITHDRAWN and the claim ends RELEASED, as the lawyer taking
   *    the quote back does (QuotationRepo.withdraw); the request goes back to a fresh 48h that nobody
   *    can join, and expires.
   * The audit row (WITHDRAWN_ACTION) is written in the same transaction, so a withdrawal never exists
   * without it and it is what the notices are found by.
   */
  static async withdraw(quote: OpenQuote, now: Date): Promise<WithdrawnQuote | null> {
    try {
      return await prisma.$transaction(async (tx) => {
        if (!(await lockRouted(tx, quote.requestId, now))) throw new MovedOn();
        const request = await tx.clientRequest.findUniqueOrThrow({ where: { id: quote.requestId }, select: { requestedOnly: true, requestedLawyerId: true } });
        const direct = request.requestedOnly && request.requestedLawyerId === quote.lawyerId;
        const withdrawn = await closeOpenQuotations(tx, { id: quote.id }, "WITHDRAWN", now);
        if (withdrawn !== 1) throw new MovedOn();
        const holdEndsAt = direct ? await QuotationRemovalRepo.keepHoldOpen(tx, quote, now) : await QuotationRemovalRepo.endHold(tx, quote, now);
        const done: WithdrawnQuote = {
          quotationId: quote.id,
          requestId: quote.requestId,
          claimId: quote.claimId,
          caseId: quote.caseId,
          lawyerId: quote.lawyerId,
          clientId: quote.clientId,
          kind: direct ? "direct" : "broadcast",
          holdEndsAt: holdEndsAt ? holdEndsAt.toISOString() : null,
        };
        await tx.auditEvent.create({ data: { caseId: quote.caseId, actorId: null, action: WITHDRAWN_ACTION, payload: { ...done, reason: REMOVAL_REASON, previousStatus: quote.status } } });
        return done;
      });
    } catch (err) {
      if (err instanceof MovedOn) return null;
      throw err;
    }
  }

  /** Direct: the claim stays open and the quote's mark on it goes, so the hold (not the old quote) ends
   * it: at least 24h from now. Returns when the hold ends, or null if the claim had already ended. */
  private static async keepHoldOpen(tx: Tx, quote: OpenQuote, now: Date): Promise<Date | null> {
    const claim = await tx.clientRequestClaim.findUnique({ where: { id: quote.claimId }, select: { outcome: true, expiresAt: true } });
    if (!claim || claim.outcome !== null) return null;
    const fresh = new Date(now.getTime() + CLAIM_HOLD_MS);
    const holdEndsAt = claim.expiresAt > fresh ? claim.expiresAt : fresh;
    await tx.clientRequestClaim.update({
      where: { id: quote.claimId },
      data: { expiresAt: holdEndsAt, reminderSentAt: null, quotedAt: null, quoteType: null, quoteAmountMinor: null, quoteCurrency: null, quoteMessage: null },
    });
    await tx.clientRequest.update({ where: { id: quote.requestId }, data: { pickByAt: null } });
    return holdEndsAt;
  }

  /** Broadcast: the lawyer's claim ends RELEASED (the quote already WITHDRAWN) and the request goes
   * back the way a released one does. Returns null: nobody has a hold left to approve in. */
  private static async endHold(tx: Tx, quote: OpenQuote, now: Date): Promise<Date | null> {
    const ended = await tx.clientRequestClaim.updateMany({
      where: { id: quote.claimId, outcome: null },
      data: { outcome: "RELEASED", endedAt: now, releaseReason: "OTHER", releaseNote: "Quotations removed" },
    });
    if (ended.count === 1) await afterClaimEnded(tx, quote.requestId, quote.lawyerId, now);
    return null;
  }

  /** Every quote the job withdrew (by its audit row), oldest first. */
  static async withdrawnByJob(): Promise<WithdrawnQuote[]> {
    const rows = await prisma.auditEvent.findMany({
      where: { action: WITHDRAWN_ACTION, payload: { path: ["reason"], equals: REMOVAL_REASON } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { payload: true },
    });
    return rows.map((r) => r.payload as unknown as WithdrawnQuote);
  }

  /** Where each notice stands, by its dedupe key (see stateOf). A key with no row has no entry. */
  static async noticeStates(): Promise<Map<string, NoticeState>> {
    const rows = await prisma.auditEvent.findMany({ where: { action: NOTICE_ACTION }, select: { payload: true } });
    const byKey = new Map<string, NoticeState[]>();
    for (const r of rows) {
      const p = r.payload as { key?: string; state?: NoticeState } | null;
      if (p?.key && p.state) byKey.set(p.key, [...(byKey.get(p.key) ?? []), p.state]);
    }
    return new Map([...byKey].map(([key, steps]) => [key, stateOf(steps)!]));
  }

  /**
   * Takes the right to send one notice, for exactly one caller: records CLAIMED unless the notice is
   * already CLAIMED or SENT (FAILED may be taken again: it is known not to have gone). The check and
   * the write sit under a lock on the key, so two runs at once cannot both take it.
   */
  static async claimNotice(quotationId: string, party: NoticeParty, caseId: string): Promise<boolean> {
    const key = noticeKey(quotationId, party);
    return prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${key}))`;
      const rows = await tx.auditEvent.findMany({ where: { action: NOTICE_ACTION, payload: { path: ["key"], equals: key } }, select: { payload: true } });
      const state = stateOf(rows.map((r) => (r.payload as { state: NoticeState }).state));
      if (state === "CLAIMED" || state === "SENT" || state === "SKIPPED") return false;
      await tx.auditEvent.create({ data: { caseId, actorId: null, action: NOTICE_ACTION, payload: { key, quotationId, party, state: "CLAIMED" } } });
      return true;
    });
  }

  /** Records how a claimed notice ended: SENT, SKIPPED (no recipient: never retried), or FAILED (so a later run may try again). */
  static async recordNotice(quotationId: string, party: NoticeParty, caseId: string, state: "SENT" | "FAILED" | "SKIPPED", error?: string): Promise<void> {
    await prisma.auditEvent.create({
      data: { caseId, actorId: null, action: NOTICE_ACTION, payload: { key: noticeKey(quotationId, party), quotationId, party, state, ...(error ? { error: error.slice(0, 200) } : {}) } },
    });
  }

  /** The key a notice is deduplicated by. */
  static keyOf(quotationId: string, party: NoticeParty): string {
    return noticeKey(quotationId, party);
  }
}
