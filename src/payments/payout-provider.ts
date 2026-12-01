import Stripe from "stripe";
import { PAYOUT_PROVIDER } from "../config";
import { forhu, type StripeTenant } from "./forhu-payment";

/**
 * Pays lawyers out of their wallet (WalletSvc). Two providers, chosen by PAYOUT_PROVIDER:
 *
 *  - DUMMY ("immediate"): the payout account is ready at once and a withdrawal is PAID on the spot.
 *    No money moves. The default, for local and dev.
 *  - STRIPE ("connect"): each wallet owner gets a Stripe Connect Express account, set up on Stripe's
 *    own onboarding pages (bank details never reach this API). A withdrawal is a transfer from the
 *    platform's balance to that account, then a payout from it to the bank (payouts are manual, so
 *    money only leaves when the lawyer asks). The payout ends on payout.paid / payout.failed, which
 *    forhu-payment delivers as Connect events (source "connect") to /api/webhooks/forhu-payment.
 *
 * Stripe calls go through forhu-payment on the wallet's Stripe account (Wallet.stripeTenant: the owner's
 * site's own once it has one, else "uk"): the connected account is made under it, and transfers come
 * out of its balance, where that site's clients' quotation payments land.
 *
 * A wallet keeps the provider its account was made with (Wallet.provider), so a dummy account is never
 * paid out through Stripe.
 */
export interface PayoutAccountRequest {
  walletId: string;
  ownerType: "ORGANIZATION" | "USER";
  ownerId: string;
  /** The Stripe account to make it under (becomes Wallet.stripeTenant). */
  stripeTenant: StripeTenant;
  email: string | null;
  name: string | null;
  /** Where the account's bank is (ISO 3166 alpha-2): GB for a UK owner, KR for a KR one paid in won.
   * Left out: GB. A KR account needs the platform's Stripe account to support Connect payouts to Korea. */
  country?: string;
}

export interface PayoutAccountStatus {
  payoutsEnabled: boolean;
  detailsSubmitted: boolean;
}

export interface PayoutRequest {
  /** Our Withdrawal id: the idempotency key for both the transfer and the payout, so a replay of the
   * same withdrawal returns what Stripe already made instead of moving the money again. */
  withdrawalId: string;
  walletId: string;
  accountId: string;
  /** The account the connected account is under (Wallet.stripeTenant). */
  stripeTenant: StripeTenant;
  amountMinor: number;
  currency: string;
}

export interface PayoutResult {
  /** PROCESSING: Stripe has the payout; its webhook ends it. */
  status: "PAID" | "PROCESSING" | "FAILED";
  transferId: string | null;
  payoutId: string | null;
  failureReason: string | null;
}

export interface ImmediatePayoutProvider {
  readonly name: "DUMMY";
  readonly mode: "immediate";
  createAccount(request: PayoutAccountRequest): Promise<{ accountId: string } & PayoutAccountStatus>;
  payout(request: PayoutRequest): Promise<PayoutResult>;
}

export interface ConnectPayoutProvider {
  readonly name: "STRIPE";
  readonly mode: "connect";
  createAccount(request: PayoutAccountRequest): Promise<{ accountId: string } & PayoutAccountStatus>;
  /** Stripe's onboarding page for the account, valid for a few minutes. */
  onboardingLink(accountId: string, returnUrl: string, refreshUrl: string, tenant: StripeTenant): Promise<string>;
  accountStatus(accountId: string, tenant: StripeTenant): Promise<PayoutAccountStatus>;
  payout(request: PayoutRequest): Promise<PayoutResult>;
  /** Takes a transfer back to the platform after its payout failed. Does nothing when it's already
   * been taken back (by an earlier call, or by someone in Stripe's dashboard). */
  reverseTransfer(transferId: string, amountMinor: number, withdrawalId: string, tenant: StripeTenant): Promise<void>;
}

export type PayoutProvider = ImmediatePayoutProvider | ConnectPayoutProvider;

export const dummyPayoutProvider: ImmediatePayoutProvider = {
  name: "DUMMY",
  mode: "immediate",
  async createAccount(request) {
    return { accountId: `dummy_acct_${request.walletId}`, payoutsEnabled: true, detailsSubmitted: true };
  },
  async payout(request) {
    return { status: "PAID", transferId: `dummy_tr_${request.withdrawalId}`, payoutId: `dummy_po_${request.withdrawalId}`, failureReason: null };
  },
};

function statusOf(account: Pick<Stripe.Account, "payouts_enabled" | "details_submitted">): PayoutAccountStatus {
  return { payoutsEnabled: !!account.payouts_enabled, detailsSubmitted: !!account.details_submitted };
}

export const stripePayoutProvider: ConnectPayoutProvider = {
  name: "STRIPE",
  mode: "connect",
  async createAccount(request) {
    const account = await forhu<Stripe.Account>("POST", "/accounts", {
      tenant: request.stripeTenant,
      body: {
        type: "express",
        country: request.country ?? "GB",
        ...(request.email ? { email: request.email } : {}),
        ...(request.name ? { business_profile: { name: request.name } } : {}),
        capabilities: { transfers: { requested: true } },
        settings: { payouts: { schedule: { interval: "manual" } } },
        metadata: { walletId: request.walletId, ownerType: request.ownerType, ownerId: request.ownerId },
      },
      // Two admins starting onboarding at once get the same account.
      idempotencyKey: `wallet-account-${request.walletId}`,
    });
    return { accountId: account.id, ...statusOf(account) };
  },
  async onboardingLink(accountId, returnUrl, refreshUrl, tenant) {
    const link = await forhu<Stripe.AccountLink>("POST", "/account-links", {
      tenant,
      body: { account: accountId, type: "account_onboarding", return_url: returnUrl, refresh_url: refreshUrl },
    });
    return link.url;
  },
  async accountStatus(accountId, tenant) {
    return statusOf(await forhu<Stripe.Account>("GET", `/accounts/${encodeURIComponent(accountId)}`, { tenant }));
  },
  async payout(request) {
    const metadata = { withdrawalId: request.withdrawalId, walletId: request.walletId };
    const tenant = request.stripeTenant;
    let transfer: Stripe.Transfer;
    try {
      transfer = await forhu<Stripe.Transfer>("POST", "/transfers", {
        tenant,
        body: { amount: request.amountMinor, currency: request.currency.toLowerCase(), destination: request.accountId, metadata },
        idempotencyKey: `withdrawal-transfer-${request.withdrawalId}`,
      });
    } catch (err) {
      if (err instanceof Stripe.errors.StripeInvalidRequestError) return { status: "FAILED", transferId: null, payoutId: null, failureReason: err.message };
      throw err;
    }
    try {
      // On the lawyer's connected account, from its balance to their bank.
      const payout = await forhu<Stripe.Payout>("POST", "/payouts", {
        tenant,
        body: { amount: request.amountMinor, currency: request.currency.toLowerCase(), metadata },
        stripeAccount: request.accountId,
        idempotencyKey: `withdrawal-payout-${request.withdrawalId}`,
      });
      if (payout.status === "paid") return { status: "PAID", transferId: transfer.id, payoutId: payout.id, failureReason: null };
      if (payout.status === "failed" || payout.status === "canceled") {
        return { status: "FAILED", transferId: transfer.id, payoutId: payout.id, failureReason: payout.failure_message ?? "The bank refused the payout." };
      }
      return { status: "PROCESSING", transferId: transfer.id, payoutId: payout.id, failureReason: null };
    } catch (err) {
      if (err instanceof Stripe.errors.StripeInvalidRequestError) return { status: "FAILED", transferId: transfer.id, payoutId: null, failureReason: err.message };
      // No answer on the payout, but the transfer is real: hand its id back so it's kept, and leave the
      // payout to WalletSvc.resumeStalledPayouts, whose replay with the same keys can't pay twice.
      return { status: "PROCESSING", transferId: transfer.id, payoutId: null, failureReason: null };
    }
  },
  async reverseTransfer(transferId, amountMinor, withdrawalId, tenant) {
    // Reversed already (a transfer.reversed from the dashboard can come before payout.failed):
    // reversing again would be refused for more than is left.
    const transfer = await forhu<Stripe.Transfer>("GET", `/transfers/${encodeURIComponent(transferId)}`, { tenant });
    const left = Math.min(amountMinor, transfer.amount - transfer.amount_reversed);
    if (left <= 0) return;
    await forhu("POST", `/transfers/${encodeURIComponent(transferId)}/reversals`, {
      tenant,
      body: { amount: left },
      idempotencyKey: `withdrawal-reversal-${withdrawalId}`,
    });
  },
};

let override: PayoutProvider | null = null;

export function payoutProvider(): PayoutProvider {
  if (override) return override;
  return PAYOUT_PROVIDER === "stripe" ? stripePayoutProvider : dummyPayoutProvider;
}

/** The provider a wallet's account was made with (Wallet.provider). */
export function payoutProviderNamed(name: string): PayoutProvider {
  if (override && override.name === name) return override;
  return name === "STRIPE" ? stripePayoutProvider : dummyPayoutProvider;
}

/** Tests only; null goes back to the configured provider. */
export function setPayoutProvider(next: PayoutProvider | null): void {
  override = next;
}
