# Stripe billing

The store server exposes a small billing API backed by the self-hosted Crimsons Postgres
(`users`, `profiles`, `premium_email_allowlist`). Entitlement stays in `profiles.is_premium`,
which the desktop app and sidecar already read.

## Endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| `POST` | `/api/billing/checkout` | Bearer access token | Body `{ "plan": "premium_monthly" \| "premium_yearly" }` → `{ id, url }` of a Stripe Checkout session |
| `POST` | `/api/billing/portal` | Bearer access token | `{ url }` of the Stripe customer portal |
| `GET` | `/api/billing/status` | Bearer access token | `{ is_premium, plans, subscription }` |
| `POST` | `/api/billing/webhook` | `Stripe-Signature` | Stripe events |

All routes answer `503 payments_disabled` until the configuration is complete (see `.env.example`).

## Guarantees

- **Fail-closed config**: live keys are refused unless `STRIPE_LIVE_ENABLED=true`; the legacy default
  `JWT_SECRET` is refused; any missing value disables billing.
- **Signed webhooks**: the raw body is verified with `STRIPE_WEBHOOK_SECRET` (5 min tolerance).
- **Exactly-once effects**: each event id is inserted into `stripe_webhook_events` in the same
  transaction as its effects. Duplicates and concurrent redeliveries are no-ops; a failure rolls back
  and returns 500 so Stripe retries.
- **Order-independent**: subscription events re-fetch the subscription from Stripe and store it only
  if the snapshot is newer than the stored one.
- **No double customer / checkout**: per-user advisory lock + Stripe idempotency keys; checkout is
  refused (409) while a subscription is active.
- **Premium** = an `active`/`trialing` subscription OR an allowlisted email.
- The success page never grants anything: only the webhook does.

## Setup (test mode first)

1. Apply `db/migrations/001_stripe_billing.sql` to the Crimsons Postgres.
2. Stripe Dashboard (test mode): create the product and CHF prices, copy the `price_…` ids.
3. Add a webhook endpoint `https://store.hoopslive.ch/api/billing/webhook` with events
   `checkout.session.completed`, `checkout.session.async_payment_succeeded`,
   `customer.subscription.created|updated|deleted|paused|resumed`, `invoice.paid`,
   `invoice.payment_failed`. Copy its `whsec_…`.
4. Enable the customer portal (Settings → Billing → Customer portal).
5. Fill `.env` on the server (`STRIPE_*`; `DATABASE_URL` and `JWT_SECRET` are shared with `lib/crimsons-auth`),
   set `PAYMENTS_ENABLED=true`, recreate the container.

Local testing: `stripe listen --forward-to localhost:3000/api/billing/webhook`, then card `4242 4242 4242 4242`.

## Tests

```bash
npm test                                                   # unit tests, integration skipped
TEST_DATABASE_URL=postgres://postgres@localhost:5432/billing_test npm test   # resets that database
```
