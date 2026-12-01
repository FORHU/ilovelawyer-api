# Stripe on your machine

Every payment in the API runs on a **dummy provider** by default: it charges nothing, settles at once and needs no keys. You only need this page to work on payments for real, in Stripe's **test mode**.

This API holds **no Stripe keys**. Every Stripe call goes through **forhu-payment**, FORHU's shared payment service, which holds each site's Stripe account (UK, KR, PH) and calls Stripe for us. Stripe's webhooks go to forhu-payment too, which checks them, stores them and posts each one, signed, to this API's `POST /api/webhooks/forhu-payment`.

## What goes through Stripe

Each flow has its own switch in `.env`. Turn on only the ones you're working on; the rest stay dummy.

| Flow | Switch in `.env` | What it uses in Stripe |
| --- | --- | --- |
| Client app: chat credit top-ups | `CLIENT_PAYMENT_PROVIDER=stripe` | Checkout, embedded in the client app |
| Lawyer app: a firm's or solo lawyer's card on file | `LAWYER_PAYMENT_PROVIDER=stripe` | Checkout in setup mode, then off-session charges |
| Client app: paying a lawyer's quote | `QUOTATION_PAYMENT_PROVIDER=stripe` | PaymentIntent and the Payment Element |
| Lawyer app: withdrawing earnings to a bank | `PAYOUT_PROVIDER=stripe` | Connect Express accounts, transfers and payouts |
| Lawyer app: AI top-ups and subscription plans | always Stripe | Checkout (payment and subscription modes) |

Subscription plans need no setup in the Stripe dashboard: the API creates each plan's Product and Price on each Stripe account the first time someone checks out there.

## Which Stripe account

Each site can have its own Stripe account. `OWN_STRIPE_ACCOUNT_SITES` lists the sites that do (`kr`, then `kr,ph`); every other site uses the shared account, `uk`. A payment record keeps the account it was made on (`stripeTenant`), so refunds, plan changes and renewals go back to the same one. Clients and lawyers alike pay on their own site's account: a PH client's chat top-up and quote payment land on the PH account. A lawyer's payout account (Stripe Connect) is made under their site's account too, so their withdrawals come out of the balance their site's clients paid into. KR clients pay lawyers directly, so KR has no quote payments or payouts.

## Setup

Once per machine. You need forhu-payment running locally first: follow its setup guide, `docs/local-setup.md` in the `forhu-payment` repo (next to this one). It walks through the Stripe sandboxes, their keys and webhooks, creates the `ilovelawyer` project with a tenant per sandbox, and gives you the `fp_test_` key and `fpwhsec_` callback secret used below.

### 1. Point this API at forhu-payment

In `.env`, pasting the two secrets in your editor (never in a chat or a commit):

```env
FORHU_PAYMENT_URL=http://localhost:3010
FORHU_PAYMENT_API_KEY=fp_test_...
FORHU_PAYMENT_CALLBACK_SECRET=fpwhsec_...
OWN_STRIPE_ACCOUNT_SITES=kr

# Only the flows you're working on:
CLIENT_PAYMENT_PROVIDER=stripe
LAWYER_PAYMENT_PROVIDER=stripe
QUOTATION_PAYMENT_PROVIDER=stripe
PAYOUT_PROVIDER=stripe
```

The frontends need no Stripe keys: the API hands them the right account's publishable key with each payment.

### 2. Restart the API

The API reads `.env` only when it starts, and `npm run dev` doesn't restart on `.env` changes. Stop it and run `npm run dev` again. Do this after every `.env` change.

### 3. Forward Stripe's webhooks to forhu-payment

Stripe can't reach `localhost`. In the **forhu-payment** folder, run its Stripe CLI listener for the sandbox you're testing, and leave it running:

```bash
read -rsp "sk_test_: " STRIPE_API_KEY; echo; export STRIPE_API_KEY
TENANT=ilovelawyer-uk-test npm run stripe:listen     # or ilovelawyer-kr-test, ilovelawyer-ph-test
```

It prints a `whsec_` signing secret. Set it on that tenant in forhu-payment as both its webhook secret and its Connect webhook secret (the CLI signs both with one secret; see forhu-payment's README). Each sandbox you test needs its own listener.

## Each time you work on payments

| Terminal | Command | Why |
| --- | --- | --- |
| any | `docker compose up -d` | Postgres, Redis and LocalStack |
| 1 | `npm run dev` (this repo) | The API |
| 2 | `npm run dev` (forhu-payment) | Calls to Stripe, and webhooks to the API |
| 3 | `npm run stripe:listen` (forhu-payment) | Stripe's webhooks to forhu-payment |
| 4, 5 | the client app and the lawyer app | To pay and to be paid |

Without the listener, most payments still finish when the app checks their status, but subscription renewals and payout results never arrive.

## Testing each flow

Pay with Stripe's test cards, with any future expiry date, any CVC and any postcode:

| Card number | What happens |
| --- | --- |
| `4242 4242 4242 4242` | Payment succeeds |
| `4000 0000 0000 0002` | Card declined |
| `4000 0025 0000 3155` | Asks for 3D Secure, then succeeds |
| `4000 0000 0000 0077` | Succeeds, and the money is available at once (use it before testing withdrawals) |

| Flow | Where | What you should see |
| --- | --- | --- |
| Chat credit top-up | Client app, a case, top up | `forhu-payment event handled` for `checkout.session.completed`; `ClientPayment` is `SUCCEEDED`; the credits are on the case |
| AI top-up | Lawyer app, account, top up | The checkout in the site's currency (won on KR); `AccountAiTopUp` is `SUCCEEDED` |
| Plan | Lawyer app, plans | `PaymentPlanSubscription` is `ACTIVE`; the subscription is in that site's Stripe sandbox |
| Card on file | Lawyer app, Organization (or profile), payment card | The card's brand and last 4 show |
| Paying a quote | Client app, a lawyer's quote, accept and pay | `payment_intent.succeeded`; the request is `ENGAGED`; the lawyer's earning is on hold |
| Withdrawing | Lawyer app, Earnings | `payout.paid` with `source: "connect"`; the withdrawal is `PAID` |

To test a withdrawal without waiting a week:

1. Pay a quote with `4000 0000 0000 0077`.
2. In the admin app, set the tenant's **earnings hold** to 0 days (Payout Settings). The sweep then makes the earning available within a minute.
3. In the lawyer app, set up payouts. Stripe's test-mode onboarding accepts test values: verification code `000000`, sort code `10-88-00`, account number `00012345`.
4. Withdraw at least the minimum (£10 by default).

Set the hold back afterwards if other developers rely on your database's settings.

## Running the API tests

The tests expect the dummy providers, and talk to a fake forhu-payment rather than the real one. If your `.env` switches any flow to Stripe, override them for the run, or a dozen payment tests fail:

```bash
QUOTATION_PAYMENT_PROVIDER=dummy PAYOUT_PROVIDER=dummy LAWYER_PAYMENT_PROVIDER=dummy CLIENT_PAYMENT_PROVIDER=dummy npm test
```

## How it works

- **One route.** forhu-payment posts every Stripe event to `POST /api/webhooks/forhu-payment` (`src/controllers/forhu-payment-webhook.controller.ts`), mounted in `src/app.ts` with the raw request body, **before** `express.json()`: the `Forhu-Signature` is over the exact bytes sent. Don't move it below the JSON parser.
- **Signatures.** Each call's `Forhu-Signature` is checked against `FORHU_PAYMENT_CALLBACK_SECRET`, and refused when forged, changed, unsigned or more than five minutes old (`src/payments/forhu-payment.ts`).
- **Events handled.** An account's own events (`source: "platform"`) go to `StripeWebhookSvc.handle`, which passes each to every billing service; its connected accounts' events (`source: "connect"`) go to `StripeWebhookSvc.handleConnect`, for the wallet:

  | Events | What they do |
  | --- | --- |
  | `checkout.session.completed`, `checkout.session.async_payment_succeeded` | Settle a client top-up, an AI top-up or a subscription checkout as paid; a session in setup mode saves a card on file |
  | `checkout.session.async_payment_failed`, `checkout.session.expired` | Settle it as failed |
  | `payment_intent.succeeded`, `payment_intent.payment_failed` | Settle a quote payment, or a charge to a card on file that Stripe finished later |
  | `refund.updated`, `refund.failed` | Bring an admin's refund to Stripe's final status |
  | `charge.dispute.created`, `charge.dispute.closed` | Keep the lawyer's earning from being released while a quote payment is disputed (only while it's still PENDING); reverse it if the dispute is lost |
  | `transfer.reversed` | Return a withdrawal's money to the available balance if its transfer is reversed before the payout is paid |
  | `invoice.paid`, `invoice.payment_failed`, `customer.subscription.updated`, `customer.subscription.deleted` | Keep a lawyer's subscription plan in step: renewals, failed renewals, changes and cancellations |
  | `account.updated`, `payout.paid`, `payout.failed` (Connect) | Update a lawyer's payout account; finish a withdrawal, or return its money if the payout failed |

  Anything else is acknowledged and ignored.
- **Never applied twice.** Every handled event is recorded in `StripeWebhookEvent` once every service has applied it, so a redelivery is answered without being applied again. If a service fails, nothing is recorded, the route answers 500, and forhu-payment retries with backoff; each service is idempotent, so the retry is safe.
- **Payments that aren't yours** (another developer, or a deployed environment, on the same Stripe account) are ignored.
- **The webhook isn't the only path.** The apps' status checks (e.g. `GET /api/client/payments/:id`, `GET /api/client/lawyer-requests/:id/payment`) ask Stripe, through forhu-payment, and settle a payment that has moved on.

## Troubleshooting

| What you see | Why, and the fix |
| --- | --- |
| `500 FORHU_PAYMENT_NOT_CONFIGURED` | `FORHU_PAYMENT_URL`, `FORHU_PAYMENT_API_KEY` or `FORHU_PAYMENT_CALLBACK_SECRET` isn't set, or the API started before they were. Set them and restart. |
| `502 PAYMENT_PROVIDER_ERROR` with `provider_code: UNAUTHORIZED` | The `fp_test_` key is wrong or revoked. Issue a new one in forhu-payment (`npm run key:create`). |
| `502 PAYMENT_PROVIDER_ERROR` with `provider_code: UNKNOWN_TENANT` | forhu-payment has no tenant for that site's account (e.g. `kr` listed in `OWN_STRIPE_ACCOUNT_SITES` but no `ilovelawyer-kr-test`). Create it, or take the site off the list. |
| `CURRENCY_NOT_ALLOWED` | The tenant in forhu-payment doesn't take that currency. Add it to the tenant's `allowedCurrencies`. |
| `Invalid Forhu-Signature` in the API's log | `FORHU_PAYMENT_CALLBACK_SECRET` isn't the project's callback secret. Copy the right one, or rotate it in forhu-payment and update `.env`. |
| Payments stay `PENDING` | The listener isn't running, or its `whsec_` isn't set on that tenant in forhu-payment. Most still settle when the app checks their status, or when a 35-minute checkout expires. |
| A withdrawal stays on its way | Connect events aren't arriving: check the tenant's Connect webhook secret is set in forhu-payment. |
| Payout onboarding fails, or "You can only create new accounts if you've signed up for Connect" | Connect isn't turned on in that Stripe account's test mode. Ask the account owner. |
| A withdrawal fails with insufficient funds | The client's payment is still in Stripe's pending balance. Pay with `4000 0000 0000 0077` next time. |
| A dozen payment tests fail | `.env` switches a flow to Stripe. See [Running the API tests](#running-the-api-tests). |

## Deployed environments

Deployed APIs hold no Stripe keys either: each environment needs `FORHU_PAYMENT_URL`, `FORHU_PAYMENT_API_KEY` and `FORHU_PAYMENT_CALLBACK_SECRET` for its forhu-payment project (a `fp_test_` key on dev and staging, `fp_live_` in production), plus `OWN_STRIPE_ACCOUNT_SITES` and the provider variables. Each Stripe account's webhook endpoints point at forhu-payment, not at this API: `/webhooks/stripe/<tenant-slug>` for the account's events, and `/webhooks/stripe-connect/<tenant-slug>` (**Events on Connected accounts**) for payouts. forhu-payment's admin API lists both URLs for each tenant.

A provider variable that isn't set means that flow's dummy, so an environment changes nothing until someone sets it.
