import type Stripe from "stripe";
import type { Earning, Wallet, WalletLedgerEntry, Withdrawal } from "@prisma/client";
import WalletRepo, { type Balances, type WalletOwner } from "../repositories/wallet.repository";
import prisma from "../lib/prisma";
import PayoutSettingsSvc from "./payout-settings.service";
import { allowedReturnUrl } from "./organization-card.service";
import SecurityAuditSvc from "./security-audit.service";
import NotificationSvc from "./notification.service";
import { payoutProvider, payoutProviderNamed } from "../payments/payout-provider";
import { tenantFor } from "../payments/forhu-payment";
import { emitToUser } from "../lib/socket";
import HttpError from "../utils/http-error";
import logger from "../utils/logger";
import { moneyText } from "../utils/money-text";
import { paysLawyerDirectly } from "../constants/client-request.constants";
import { PAYOUT_COUNTRY_BY_CURRENCY, payoutsAvailableFor } from "../constants/payout.constants";
import { CLIENT_HANDOFF_SOCKET_EVENTS, type WalletUpdatedEvent } from "../types/client-handoff";

const money = (amountMinor: number, currency: string) => ({ amountMinor, currency });

/** 409 PAYOUTS_NOT_AVAILABLE for a wallet whose currency has no payout route yet (won). */
function assertPayoutsAvailable(wallet: Wallet) {
  if (!payoutsAvailableFor(wallet.currency)) {
    throw new HttpError(
      wallet.currency === "KRW" ? "Payouts to Korea aren't available yet. Your earnings stay in your wallet until they are." : `Payouts in ${wallet.currency} aren't available yet.`,
      409,
      "PAYOUTS_NOT_AVAILABLE",
      { currency: wallet.currency },
    );
  }
}

/** A Stripe withdrawal with no payout this long after it was made gets its payout run again... */
const STALLED_PAYOUT_AFTER_MS = 5 * 60_000;
/** ...until Stripe's idempotency keys expire (24h); past that a replay could pay twice, so ops decide. */
const STALLED_PAYOUT_MAX_AGE_MS = 23 * 60 * 60_000;

/** Who a claim's earnings are paid to. The one place that decides it (see the backlog in CONTEXT.md:
 * firm or lawyer as payee): for now the firm the lawyer claimed under, else the solo lawyer. A rule
 * that pays a firm's lawyers to their own wallets changes this function and nothing else; each
 * earning keeps the wallet it was paid into. */
export function payeeOf(claim: { organizationId: string | null; lawyerId: string }): WalletOwner {
  return claim.organizationId ? { ownerType: "ORGANIZATION", ownerId: claim.organizationId } : { ownerType: "USER", ownerId: claim.lawyerId };
}

/** Who may see and withdraw from a wallet: a firm's OWNERs and ADMINs, or the person whose own it
 * is. The routes check the same (requireOrgRole, /users/me); this is for anything that reaches a
 * wallet another way, and for who to tell when it changes. */
export async function walletManagers(owner: WalletOwner): Promise<string[]> {
  if (owner.ownerType === "USER") return [owner.ownerId];
  const rows = await prisma.organizationMember.findMany({
    where: { organizationId: owner.ownerId, status: "ACCEPTED", role: { in: ["OWNER", "ADMIN"] } },
    select: { userId: true },
  });
  return rows.map((r) => r.userId);
}

async function tenantIdOfOwner(owner: WalletOwner): Promise<string | null> {
  if (owner.ownerType === "ORGANIZATION") return (await prisma.organization.findUnique({ where: { id: owner.ownerId }, select: { tenantId: true } }))?.tenantId ?? null;
  return (await prisma.user.findUnique({ where: { id: owner.ownerId }, select: { tenantId: true } }))?.tenantId ?? null;
}

/** The site (Tenant.code) an owner works on: the firm's, or the solo lawyer's own. */
async function siteOfOwner(owner: WalletOwner): Promise<string | null> {
  const tenant = { select: { code: true } } as const;
  if (owner.ownerType === "ORGANIZATION") return (await prisma.organization.findUnique({ where: { id: owner.ownerId }, select: { tenant } }))?.tenant.code ?? null;
  return (await prisma.user.findUnique({ where: { id: owner.ownerId }, select: { tenant } }))?.tenant?.code ?? null;
}

/** The Stripe account a wallet's Connect account is under (Wallet.stripeTenant). */
const stripeTenantOf = (wallet: Wallet) => tenantFor(null, wallet.stripeTenant);

/** The currency an owner's wallet is in: their site's request currency (KRW for a KR firm or
 * lawyer), so a KR lawyer's earnings and withdrawals are in won. A wallet already holding money in
 * another currency keeps it (WalletRepo.realignCurrency). */
async function currencyOfOwner(owner: WalletOwner): Promise<string> {
  const tenantId = await tenantIdOfOwner(owner);
  if (!tenantId) return "GBP";
  return (await PayoutSettingsSvc.forTenant(tenantId)).currency;
}

async function ownerName(owner: WalletOwner): Promise<{ name: string | null; email: string | null }> {
  if (owner.ownerType === "ORGANIZATION") return { name: (await prisma.organization.findUnique({ where: { id: owner.ownerId }, select: { name: true } }))?.name ?? null, email: null };
  const user = await prisma.user.findUnique({ where: { id: owner.ownerId }, select: { name: true, email: true } });
  return { name: user?.name ?? null, email: user?.email ?? null };
}

function balancesDto(b: Balances, currency: string) {
  return { pending: money(b.PENDING, currency), available: money(b.AVAILABLE, currency), reserved: money(b.RESERVED, currency), withdrawn: money(b.WITHDRAWN, currency) };
}

export function earningDto(e: Earning) {
  return {
    id: e.id,
    requestId: e.requestId,
    quotationId: e.quotationId,
    status: e.status,
    gross: money(e.grossMinor, e.currency),
    platformFee: money(e.platformFeeMinor, e.currency),
    net: money(e.netMinor, e.currency),
    reversed: money(e.reversedMinor, e.currency),
    disputed: e.disputed,
    availableAt: e.availableAt,
    releasedAt: e.releasedAt,
    createdAt: e.createdAt,
  };
}

export function withdrawalDto(w: Withdrawal) {
  return { id: w.id, status: w.status, amount: money(w.amountMinor, w.currency), failureReason: w.failureReason, paidAt: w.paidAt, createdAt: w.createdAt };
}

function entryDto(e: WalletLedgerEntry) {
  return { id: e.id, bucket: e.bucket, kind: e.kind, amount: money(e.amountMinor, e.currency), sourceId: e.sourceId, note: e.note, createdAt: e.createdAt };
}

/**
 * A payee's wallet (Wallet) and paying it out (Withdrawal): what the lawyer app's Earnings page shows
 * and does. Earnings come in from QuotationPaymentSvc and wait PENDING for the tenant's hold, then
 * the sweep releases them to AVAILABLE (releaseDue). A withdrawal reserves part of the available
 * balance, then the payout provider moves it to the owner's bank through Stripe Connect; the
 * reserve becomes WITHDRAWN on payout.paid, or goes back to AVAILABLE on payout.failed.
 */
export default class WalletSvc {
  /** The owner's wallet, made on first use, in their site's currency. One made in another currency
   * that holds nothing in it yet (pounds, before KR earned in won) moves over. */
  static async walletOf(owner: WalletOwner, currency?: string): Promise<Wallet> {
    const want = currency ?? (await currencyOfOwner(owner));
    return WalletRepo.realignCurrency(await WalletRepo.findOrCreate(owner, want), want);
  }

  /** Wallet in the contract: the balances, the payout account, and the tenant's terms. */
  static async get(owner: WalletOwner) {
    const wallet = await WalletSvc.walletOf(owner);
    return WalletSvc.dto(wallet);
  }

  static async ledger(owner: WalletOwner, page: number, limit: number) {
    const wallet = await WalletSvc.walletOf(owner);
    const { total, data } = await WalletRepo.listEntries(wallet.id, page, limit);
    return { total, data: data.map(entryDto) };
  }

  static async earnings(owner: WalletOwner, page: number, limit: number) {
    const wallet = await WalletSvc.walletOf(owner);
    const { total, data } = await WalletRepo.listEarnings(wallet.id, page, limit);
    return { total, data: data.map(earningDto) };
  }

  static async withdrawals(owner: WalletOwner, page: number, limit: number) {
    const wallet = await WalletSvc.walletOf(owner);
    const { total, data } = await WalletRepo.listWithdrawals(wallet.id, page, limit);
    return { total, data: data.map(withdrawalDto) };
  }

  /**
   * Starts (or carries on) setting up where the owner is paid: makes their payout account on first
   * use, then returns Stripe's onboarding page to send them to (null with the dummy, which is ready at
   * once). Audited, as changing where money goes.
   */
  static async startOnboarding(owner: WalletOwner, userId: string, returnUrl: string) {
    const site = await siteOfOwner(owner);
    if (site !== "KR" && paysLawyerDirectly(site)) throw new HttpError("Clients pay their lawyer directly on this site.", 409, "LAWYER_FEES_DIRECT");
    let wallet = await WalletSvc.walletOf(owner);
    assertPayoutsAvailable(wallet);
    const provider = wallet.provider ? payoutProviderNamed(wallet.provider) : payoutProvider();
    if (!wallet.stripeAccountId) {
      const { name, email } = await ownerName(owner);
      // The payout account is in the country of the wallet's currency (only GB so far).
      const country = PAYOUT_COUNTRY_BY_CURRENCY[wallet.currency];
      // Under the owner's site's own Stripe account once it has one, else the shared one: where that
      // site's clients' quote payments land, so its transfers have a balance to come out of.
      const stripeTenant = tenantFor(site);
      const account = await provider.createAccount({ walletId: wallet.id, ownerType: owner.ownerType, ownerId: owner.ownerId, stripeTenant, email, name, country });
      wallet = await WalletRepo.setAccount(wallet.id, {
        provider: provider.name,
        stripeAccountId: account.accountId,
        stripeTenant,
        payoutsEnabled: account.payoutsEnabled,
        detailsSubmitted: account.detailsSubmitted,
      });
    }
    await SecurityAuditSvc.record({
      action: "wallet.payout_account_started",
      actorId: userId,
      organizationId: owner.ownerType === "ORGANIZATION" ? owner.ownerId : null,
      targetType: "wallet",
      targetId: wallet.id,
      payload: { provider: provider.name },
    });
    const back = allowedReturnUrl(returnUrl);
    const url = provider.mode === "connect" ? await provider.onboardingLink(wallet.stripeAccountId!, back, back, stripeTenantOf(wallet)) : null;
    return { url, wallet: await WalletSvc.dto(wallet) };
  }

  /** Reads the payout account's state from Stripe again (the app coming back from onboarding, before
   * account.updated arrives). */
  static async refreshAccount(owner: WalletOwner) {
    let wallet = await WalletSvc.walletOf(owner);
    if (wallet.stripeAccountId && wallet.provider) {
      const provider = payoutProviderNamed(wallet.provider);
      if (provider.mode === "connect") wallet = await WalletRepo.setAccountStatus(wallet.id, await provider.accountStatus(wallet.stripeAccountId, stripeTenantOf(wallet)));
    }
    return WalletSvc.dto(wallet);
  }

  /**
   * Withdraws `amountMinor` of the available balance to the owner's bank. At least the tenant's
   * minimum (400 WITHDRAWAL_BELOW_MINIMUM), at most what's available (409 INSUFFICIENT_BALANCE), and
   * only with a payout account Stripe has enabled (409 PAYOUT_ACCOUNT_REQUIRED). The same
   * `idempotencyKey` (the Idempotency-Key header) returns the same withdrawal, so a retried request
   * can't pay out twice. Audited.
   */
  static async withdraw(owner: WalletOwner, userId: string, amountMinor: number, idempotencyKey: string) {
    const wallet = await WalletSvc.walletOf(owner);
    assertPayoutsAvailable(wallet);
    if (!wallet.stripeAccountId || !wallet.provider || !wallet.payoutsEnabled) {
      throw new HttpError("Set up your payout account before withdrawing.", 409, "PAYOUT_ACCOUNT_REQUIRED");
    }
    const tenantId = await tenantIdOfOwner(owner);
    const terms = tenantId ? await PayoutSettingsSvc.forTenant(tenantId) : null;
    const minMinor = terms?.minWithdrawalMinor ?? 0;
    const reserved = await WalletRepo.reserveWithdrawal({
      walletId: wallet.id,
      requestedById: userId,
      amountMinor,
      currency: wallet.currency,
      provider: wallet.provider,
      idempotencyKey: `${wallet.id}:${idempotencyKey}`,
      minMinor,
    });
    if ("refused" in reserved) {
      if (reserved.refused === "BELOW_MINIMUM") {
        throw new HttpError(`The smallest withdrawal is ${moneyText(minMinor, wallet.currency)}.`, 400, "WITHDRAWAL_BELOW_MINIMUM", { minimum: money(minMinor, wallet.currency) });
      }
      throw new HttpError("That's more than your available balance.", 409, "INSUFFICIENT_BALANCE", { available: money(reserved.available, wallet.currency) });
    }
    if (reserved.existing) return withdrawalDto(reserved.withdrawal);

    const withdrawal = reserved.withdrawal;
    await SecurityAuditSvc.record({
      action: "wallet.withdrawal_requested",
      actorId: userId,
      organizationId: owner.ownerType === "ORGANIZATION" ? owner.ownerId : null,
      targetType: "wallet",
      targetId: wallet.id,
      payload: { withdrawalId: withdrawal.id, amountMinor },
    });

    await WalletSvc.runPayout(withdrawal, wallet);
    await WalletSvc.changed(wallet.id, owner);
    return withdrawalDto((await WalletRepo.findWithdrawal(withdrawal.id))!);
  }

  /**
   * The sweep: Stripe withdrawals still PROCESSING with no payout a few minutes on, because Stripe
   * gave no answer to the transfer or the payout. Runs the payout again: it uses the withdrawal's own
   * idempotency keys, so Stripe hands back the transfer or payout it already made and only makes what's
   * missing. Within Stripe's 24h key window only; an older one is left for ops to settle. Returns
   * how many were resumed.
   */
  static async resumeStalledPayouts(now: Date = new Date()): Promise<number> {
    const stalled = await WalletRepo.findStalledWithdrawals(new Date(now.getTime() - STALLED_PAYOUT_MAX_AGE_MS), new Date(now.getTime() - STALLED_PAYOUT_AFTER_MS));
    let resumed = 0;
    for (const withdrawal of stalled) {
      const wallet = withdrawal.wallet;
      if (!wallet.provider || !wallet.stripeAccountId) continue;
      try {
        await WalletSvc.runPayout(withdrawal, wallet);
        const after = await WalletRepo.findWithdrawal(withdrawal.id);
        if (after?.payoutId || after?.status !== "PROCESSING") {
          resumed++;
          await WalletSvc.changedById(wallet.id);
        }
      } catch (err) {
        logger.error("Wallet: stalled payout couldn't be resumed", { withdrawalId: withdrawal.id, err: err instanceof Error ? err.message : String(err) });
      }
    }
    return resumed;
  }

  /** Sends one reserved withdrawal through its provider and records what came back. Throws only when
   * the provider gave no answer at all (resumeStalledPayouts tries again). */
  private static async runPayout(withdrawal: Withdrawal, wallet: Wallet) {
    const provider = payoutProviderNamed(wallet.provider!);
    try {
      const result = await provider.payout({
        withdrawalId: withdrawal.id,
        walletId: wallet.id,
        accountId: wallet.stripeAccountId!,
        stripeTenant: stripeTenantOf(wallet),
        amountMinor: withdrawal.amountMinor,
        currency: withdrawal.currency,
      });
      if (result.status === "PROCESSING") {
        // Kept even without a payout id: the transfer is real, and transfer.reversed finds it by this.
        await WalletRepo.setWithdrawalIds(withdrawal.id, result);
      } else {
        if (result.status === "FAILED" && result.transferId && provider.mode === "connect") {
          await provider.reverseTransfer(result.transferId, withdrawal.amountMinor, withdrawal.id, stripeTenantOf(wallet));
        }
        await WalletSvc.settleWithdrawal(withdrawal.id, result.status === "PAID" ? { paid: true } : { paid: false, reason: result.failureReason ?? "The payout failed." }, result);
      }
    } catch (err) {
      // No answer: the reserve stays, and resumeStalledPayouts replays it with the same keys.
      logger.error("Wallet: payout provider unreachable", { withdrawalId: withdrawal.id, err: err instanceof Error ? err.message : String(err) });
    }
  }

  /** The sweep (ClientRequestSweepQueue): releases every earning whose hold is over to AVAILABLE, and
   * tells each wallet's managers. Returns how many were released. */
  static async releaseDue(now: Date = new Date()): Promise<number> {
    let released = 0;
    const wallets = new Set<string>();
    for (const earning of await WalletRepo.findReleasable(now)) {
      try {
        const done = await WalletRepo.release(earning, now);
        if (done) {
          released++;
          wallets.add(done.walletId);
        }
      } catch (err) {
        logger.error("Wallet: release failed", { earningId: earning.id, err });
      }
    }
    for (const walletId of wallets) await WalletSvc.changedById(walletId);
    return released;
  }

  /**
   * An event from a lawyer's connected account (POST /api/webhooks/stripe-connect): account.updated
   * keeps the payout account's state; payout.paid / payout.failed end the withdrawal it belongs to.
   */
  static async applyConnectEvent(event: Stripe.Event) {
    switch (event.type) {
      case "account.updated": {
        const account = event.data.object as Stripe.Account;
        const wallet = await WalletRepo.findByStripeAccount(account.id);
        if (!wallet) return;
        await WalletRepo.setAccountStatus(wallet.id, { payoutsEnabled: !!account.payouts_enabled, detailsSubmitted: !!account.details_submitted });
        await WalletSvc.changedById(wallet.id);
        return;
      }
      case "payout.paid":
      case "payout.failed": {
        const payout = event.data.object as Stripe.Payout;
        const withdrawal = (payout.metadata?.withdrawalId ? await WalletRepo.findWithdrawal(payout.metadata.withdrawalId) : null) ?? (await WalletRepo.findWithdrawalByPayout(payout.id));
        if (!withdrawal) {
          logger.info("Stripe Connect webhook: no withdrawal of ours", { payoutId: payout.id });
          return;
        }
        if (event.type === "payout.paid") {
          if (withdrawal.status === "FAILED") {
            // Its reserve went back to AVAILABLE, yet the bank has the money: paid twice unless ops take
            // it back. Not moved here, as the PAID-then-failed case below.
            logger.error("Wallet: payout paid for a withdrawal that had failed; reconcile by hand", { withdrawalId: withdrawal.id, walletId: withdrawal.walletId, payoutId: payout.id });
            return;
          }
          await WalletSvc.settleWithdrawal(withdrawal.id, { paid: true }, { payoutId: payout.id });
        } else if (withdrawal.status === "PROCESSING") {
          // The money is back on the connected account: take the transfer back to the platform, so the
          // wallet's AVAILABLE balance (which it returns to) is real.
          const wallet = await WalletRepo.findById(withdrawal.walletId);
          const provider = wallet?.provider ? payoutProviderNamed(wallet.provider) : null;
          if (wallet && withdrawal.transferId && provider?.mode === "connect") {
            await provider.reverseTransfer(withdrawal.transferId, withdrawal.amountMinor, withdrawal.id, stripeTenantOf(wallet));
          }
          await WalletSvc.settleWithdrawal(withdrawal.id, { paid: false, reason: payout.failure_message ?? "The bank refused the payout." }, { payoutId: payout.id });
        } else if (withdrawal.status === "PAID") {
          // A bank can return a payout days after Stripe called it paid. The money is back on the
          // connected account; it's not moved here, so a PAID withdrawal never pays out twice.
          logger.error("Wallet: payout failed after it was paid; reconcile by hand", { withdrawalId: withdrawal.id, walletId: withdrawal.walletId, payoutId: payout.id });
        }
        // FAILED already (its transfer reversed first): nothing left to do.
        return;
      }
      default:
        return;
    }
  }

  /**
   * transfer.reversed on the platform's own webhook (POST /api/webhooks/stripe: transfers are the
   * platform's objects, so it never comes to the Connect one). The transfer is a withdrawal's, taken
   * back to the platform:
   *  - by us, after its payout failed: the withdrawal is FAILED already, nothing to do;
   *  - in Stripe's dashboard while the withdrawal is PROCESSING: not undone here either. Reversing the
   *    transfer doesn't stop a payout already on its way (the connected account goes negative and it
   *    usually still lands), so the reserve stays where it is and the payout's own outcome settles it:
   *    payout.failed puts it back in AVAILABLE, payout.paid marks it PAID. A payout that was never
   *    made is refused when resumeStalledPayouts replays it (the account has nothing to pay out), which
   *    fails it the same way. Logged for ops, who may need to collect the negative balance;
   *  - after it was PAID, or only in part: the lawyer's bank has the money, so putting it back in their
   *    balance could pay them twice. Logged for ops to settle with an ADJUSTMENT.
   */
  static async applyTransferReversal(transfer: Stripe.Transfer) {
    const withdrawal =
      (transfer.metadata?.withdrawalId ? await WalletRepo.findWithdrawal(transfer.metadata.withdrawalId) : null) ?? (await WalletRepo.findWithdrawalByTransfer(transfer.id));
    if (!withdrawal) {
      logger.info("Stripe webhook: transfer reversed, no withdrawal of ours", { transferId: transfer.id });
      return;
    }
    if (withdrawal.status === "FAILED" || withdrawal.status === "REJECTED") return;
    logger.error(
      withdrawal.status === "PROCESSING"
        ? "Wallet: transfer reversed while its payout is on its way; the payout's outcome settles the withdrawal, check the connected account's balance"
        : "Wallet: transfer reversed outside a failed payout; reconcile by hand",
      {
        withdrawalId: withdrawal.id,
        walletId: withdrawal.walletId,
        status: withdrawal.status,
        transferId: transfer.id,
        payoutId: withdrawal.payoutId,
        amountMinor: transfer.amount,
        reversedMinor: transfer.amount_reversed,
      },
    );
  }

  /** Every wallet with its balances, for the admin app. */
  static async listForAdmin(page: number, limit: number) {
    const { total, data, balances } = await WalletRepo.listAll(page, limit);
    const orgIds = data.filter((w) => w.ownerType === "ORGANIZATION").map((w) => w.ownerId);
    const userIds = data.filter((w) => w.ownerType === "USER").map((w) => w.ownerId);
    const [orgs, users] = await Promise.all([
      orgIds.length ? prisma.organization.findMany({ where: { id: { in: orgIds } }, select: { id: true, name: true } }) : [],
      userIds.length ? prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, email: true } }) : [],
    ]);
    const names = new Map<string, string>([...orgs.map((o) => [o.id, o.name] as const), ...users.map((u) => [u.id, u.name || u.email] as const)]);
    return {
      total,
      data: data.map((w) => ({
        id: w.id,
        owner: { type: w.ownerType, id: w.ownerId, name: names.get(w.ownerId) ?? null },
        balances: balancesDto(balances.get(w.id)!, w.currency),
        payoutAccount: { provider: w.provider, connected: !!w.stripeAccountId, payoutsEnabled: w.payoutsEnabled },
        createdAt: w.createdAt,
      })),
    };
  }

  private static async settleWithdrawal(id: string, outcome: { paid: true } | { paid: false; reason: string }, ids: { transferId?: string | null; payoutId?: string | null }) {
    const ended = await WalletRepo.settleWithdrawal(id, outcome, ids);
    if (!ended) return;
    const wallet = await WalletRepo.findById(ended.walletId);
    if (!wallet) return;
    const owner = { ownerType: wallet.ownerType, ownerId: wallet.ownerId };
    await WalletSvc.changed(wallet.id, owner);
    if (!outcome.paid) {
      for (const userId of await walletManagers(owner)) {
        await NotificationSvc.create({
          userId,
          type: "CLIENT_REQUEST",
          title: "A withdrawal couldn't be paid",
          message: `${outcome.reason} The money is back in your available balance.`,
          // The lawyer app's Earnings section: on the firm's Organization page, or a solo lawyer's Profile.
          link: owner.ownerType === "ORGANIZATION" ? "/homepage/organization" : "/homepage/profile",
        }).catch((err) => logger.error("Wallet: failed to create notification", { err, withdrawalId: id }));
      }
    }
  }

  private static async dto(wallet: Wallet) {
    const owner = { ownerType: wallet.ownerType, ownerId: wallet.ownerId };
    const [balances, tenantId] = await Promise.all([WalletRepo.balances(wallet.id), tenantIdOfOwner(owner)]);
    const terms = tenantId ? await PayoutSettingsSvc.forTenant(tenantId) : null;
    return {
      id: wallet.id,
      owner: { type: wallet.ownerType, id: wallet.ownerId },
      currency: wallet.currency,
      balances: balancesDto(balances, wallet.currency),
      payoutAccount: {
        // False while the wallet's currency has no payout route (won): no set-up, no withdrawals.
        available: payoutsAvailableFor(wallet.currency),
        provider: wallet.provider,
        connected: !!wallet.stripeAccountId,
        detailsSubmitted: wallet.detailsSubmitted,
        payoutsEnabled: wallet.payoutsEnabled,
      },
      minWithdrawal: money(terms?.minWithdrawalMinor ?? 0, wallet.currency),
      earningsHoldDays: terms?.earningsHoldDays ?? null,
    };
  }

  /** Tells the wallet's managers to refetch it (wallet:updated). */
  static async changed(walletId: string, owner: WalletOwner) {
    const event: WalletUpdatedEvent = { walletId };
    for (const userId of await walletManagers(owner)) emitToUser(userId, CLIENT_HANDOFF_SOCKET_EVENTS.WALLET_UPDATED, event);
  }

  static async changedById(walletId: string) {
    const wallet = await WalletRepo.findById(walletId);
    if (wallet) await WalletSvc.changed(wallet.id, { ownerType: wallet.ownerType, ownerId: wallet.ownerId });
  }
}
