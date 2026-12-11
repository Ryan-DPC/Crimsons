-- Stripe billing for the self-hosted Crimsons Postgres.
-- Requires the existing auth tables: users(id uuid), profiles(id uuid, is_premium boolean)
-- and premium_email_allowlist(email text).
-- Idempotent: safe to run more than once.

BEGIN;

CREATE TABLE IF NOT EXISTS stripe_customers (
  user_id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL UNIQUE,
  livemode boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stripe_subscriptions (
  stripe_subscription_id text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  stripe_customer_id text NOT NULL,
  stripe_price_id text,
  plan text,
  status text NOT NULL,
  cancel_at_period_end boolean NOT NULL DEFAULT false,
  current_period_start timestamptz,
  current_period_end timestamptz,
  canceled_at timestamptz,
  livemode boolean NOT NULL,
  -- Stripe object timestamp of the snapshot stored, used to ignore stale writes.
  stripe_snapshot_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_subscriptions_user_idx ON stripe_subscriptions (user_id);
CREATE INDEX IF NOT EXISTS stripe_subscriptions_active_idx
  ON stripe_subscriptions (user_id) WHERE status IN ('active', 'trialing');

-- Audit ledger only; entitlement comes from stripe_subscriptions.
CREATE TABLE IF NOT EXISTS stripe_payments (
  id bigserial PRIMARY KEY,
  user_id uuid REFERENCES users (id) ON DELETE SET NULL,
  stripe_customer_id text,
  stripe_invoice_id text UNIQUE,
  stripe_checkout_session_id text UNIQUE,
  stripe_subscription_id text,
  amount_cents bigint,
  currency text,
  status text NOT NULL,
  livemode boolean NOT NULL,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS stripe_payments_user_idx ON stripe_payments (user_id);

-- Webhook idempotency: one row per Stripe event id, written in the same
-- transaction as the effects of that event.
CREATE TABLE IF NOT EXISTS stripe_webhook_events (
  event_id text PRIMARY KEY,
  event_type text NOT NULL,
  livemode boolean NOT NULL,
  processed_at timestamptz NOT NULL DEFAULT now()
);

COMMIT;
