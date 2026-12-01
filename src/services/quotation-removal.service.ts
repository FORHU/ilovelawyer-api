import QuotationRemovalRepo, { type NoticeParty, type OpenQuote, type WithdrawnQuote } from "../repositories/quotation-removal.repository";
import LawyerProfileRepo from "../repositories/lawyer-profile.repository";
import NotificationSvc from "./notification.service";
import prisma from "../lib/prisma";
import { sendEmail } from "../utils/mailer";
import { renderTemplate } from "../utils/template";
import { emailLinkOriginForAccount } from "../utils/tenant-host";
import { fill, wordingFor } from "../constants/request-wording";
import logger from "../utils/logger";

/** How many quotes are read at a time. Each is withdrawn in a transaction of its own, so a stop
 * between two of them leaves every one either done or untouched. */
const BATCH = 100;

const LAWYER_INBOX_PATH = "/homepage/client-requests";

/** A short reference a lawyer and a client can both quote to support: never a name. */
const refOf = (requestId: string) => `#${requestId.slice(0, 8)}`;

export interface RemovalReport {
  /** false: nothing was written (the default). */
  apply: boolean;
  /** DRAFT or SENT quotes found. */
  found: number;
  /** By site, status and kind, e.g. "UK SENT direct": how many. */
  groups: Record<string, number>;
  /** Ids only (no names, no emails): what would change, or what did. */
  quotes: { quotationId: string; requestId: string }[];
  /** Withdrawn by this run. */
  withdrawn: number;
  /** Left as they were because the quote or request had moved on (or the request is not ROUTED). */
  movedOn: number;
  notices: {
    /** Dry run: how many it would send (two per quote, plus any a run before left undone). */
    wouldSend: number;
    sent: number;
    failed: number;
    /** Claimed by an earlier run that died before saying whether it went: never sent again. */
    unconfirmed: number;
    alreadySent: number;
    /** Nobody to tell (the user row is gone): recorded as skipped, not as sent. */
    skipped: number;
  };
}

export interface RemovalOptions {
  apply?: boolean;
  now?: Date;
  /** Receives one line at a time (the script prints them). */
  log?: (line: string) => void;
}

/**
 * The one-off job that runs at release (QuotationRemovalRepo): every quote still DRAFT or SENT is
 * withdrawn, and its lawyer and its client are told once. It touches no money. Dry run unless
 * `apply`. Safe to run again, and to run after a stop halfway: a quote is only ever withdrawn once,
 * and a notice is only ever claimed once. Whether a claimed notice really went is unknown if the run
 * died between the claim and the send, so such a notice is reported (`unconfirmed`), not sent again.
 */
export default class QuotationRemovalSvc {
  static async run(options: RemovalOptions = {}): Promise<RemovalReport> {
    const apply = options.apply === true;
    const now = options.now ?? new Date();
    const log = options.log ?? (() => undefined);
    const report: RemovalReport = {
      apply,
      found: 0,
      groups: {},
      quotes: [],
      withdrawn: 0,
      movedOn: 0,
      notices: { wouldSend: 0, sent: 0, failed: 0, unconfirmed: 0, alreadySent: 0, skipped: 0 },
    };

    let after: string | null = null;
    for (;;) {
      const batch: OpenQuote[] = await QuotationRemovalRepo.findOpen(after, BATCH);
      if (batch.length === 0) break;
      after = batch[batch.length - 1]!.id;
      for (const quote of batch) {
        report.found++;
        const group = `${quote.site} ${quote.status} ${quote.kind}`;
        report.groups[group] = (report.groups[group] ?? 0) + 1;
        report.quotes.push({ quotationId: quote.id, requestId: quote.requestId });
        if (!apply) continue;
        const done = await QuotationRemovalRepo.withdraw(quote, now);
        if (done) report.withdrawn++;
        else report.movedOn++;
      }
      log(`read ${report.found} quote(s), withdrawn ${report.withdrawn}`);
    }

    // Notices: for the quotes withdrawn by this run and by any run before it that stopped halfway.
    const states = await QuotationRemovalRepo.noticeStates();
    const withdrawn = await QuotationRemovalRepo.withdrawnByJob();
    for (const w of withdrawn) {
      for (const party of ["LAWYER", "CLIENT"] as const) {
        const state = states.get(QuotationRemovalRepo.keyOf(w.quotationId, party));
        if (state === "SENT") report.notices.alreadySent++;
        else if (state === "SKIPPED") report.notices.skipped++;
        else if (state === "CLAIMED") report.notices.unconfirmed++;
        else if (!apply) report.notices.wouldSend++;
        else await QuotationRemovalSvc.notify(w, party, report);
      }
    }
    // A dry run has withdrawn nothing yet, so the quotes it found are all still to be told, two notices each.
    if (!apply) report.notices.wouldSend += report.quotes.length * 2;
    return report;
  }

  /** Sends one notice if this run can take it, and records how it ended. */
  private static async notify(w: WithdrawnQuote, party: NoticeParty, report: RemovalReport): Promise<void> {
    if (!(await QuotationRemovalRepo.claimNotice(w.quotationId, party, w.caseId))) {
      report.notices.alreadySent++;
      return;
    }
    try {
      const delivered = await QuotationRemovalSvc.deliver(w, party);
      await QuotationRemovalRepo.recordNotice(w.quotationId, party, w.caseId, delivered ? "SENT" : "SKIPPED");
      if (delivered) report.notices.sent++;
      else report.notices.skipped++;
    } catch (err) {
      logger.error("Quotation removal: notice failed", { quotationId: w.quotationId, party, err });
      await QuotationRemovalRepo.recordNotice(w.quotationId, party, w.caseId, "FAILED", err instanceof Error ? err.message : String(err));
      report.notices.failed++;
    }
  }

  /** The email first, then the bell: a failed email is tried again later with nothing sent twice. */
  /** False when there is nobody to tell (no user row): nothing went, so it must not be recorded as sent. */
  private static async deliver(w: WithdrawnQuote, party: NoticeParty): Promise<boolean> {
    const user = await prisma.user.findUnique({ where: { id: party === "LAWYER" ? w.lawyerId : w.clientId }, select: { id: true, email: true, role: true, tenant: { select: { code: true } } } });
    if (!user) return false;
    const site = party === "LAWYER" ? ((await LawyerProfileRepo.findLawyerTenant(user.id))?.tenantCode ?? user.tenant?.code ?? "UK") : (user.tenant?.code ?? "UK");
    const wording = wordingFor(site).removalNotice[party === "LAWYER" ? "lawyer" : "client"];
    const origin = emailLinkOriginForAccount({ role: party === "LAWYER" ? "LAWYER" : "USER", tenant: { code: site } }, null);
    const path = party === "LAWYER" ? `${LAWYER_INBOX_PATH}/${w.requestId}` : `/cases/${w.caseId}`;
    // A direct request whose claim has already ended (no hold end) has nothing left to approve: it reads as "nothing more to do".
    const canStillApprove = w.kind === "direct" && !!w.holdEndsAt;
    const until = w.holdEndsAt ? formatFor(site, new Date(w.holdEndsAt)) : "";
    const message = fill(canStillApprove ? wording.direct : wording.other, { ref: refOf(w.requestId), until });
    const link = `${origin}${path}`;

    if (user.email) {
      const text = `${message}\n\n${link}`;
      if (site === "KR") await sendEmail({ to: user.email, subject: wording.subject, text });
      else await sendEmail({ to: user.email, subject: wording.subject, text, html: await renderTemplate("quotation-removal-notice", { heading: wording.heading, message, link, button: wording.button }) });
    }
    await NotificationSvc.create({ userId: user.id, type: "CLIENT_REQUEST", title: wording.heading, message, link: path }).catch((err) =>
      logger.error("Quotation removal: bell failed", { quotationId: w.quotationId, party, err }),
    );
    return true;
  }
}

/** A time as the person reads it: UK and PH in English, KR in Korean, each in its own zone. */
function formatFor(site: string, date: Date): string {
  if (site === "KR") return date.toLocaleString("ko-KR", { dateStyle: "full", timeStyle: "short", timeZone: "Asia/Seoul" });
  if (site === "PH") return date.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "Asia/Manila" });
  return date.toLocaleString("en-GB", { dateStyle: "full", timeStyle: "short", timeZone: "Europe/London" });
}
