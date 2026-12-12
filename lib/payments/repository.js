/**
 * SQL access for billing. Every function takes a pg client (pool or
 * transaction client) so callers decide the transaction boundaries.
 */

export const PREMIUM_STATUSES = Object.freeze(['active', 'trialing']);

/**
 * @typedef {import('pg').Pool | import('pg').PoolClient} Queryable
 */

/**
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<{ id: string, email: string, email_verified: boolean, is_premium: boolean } | null>}
 */
export async function findUser(db, userId) {
  const res = await db.query(
    `SELECT u.id, u.email, u.email_verified, COALESCE(p.is_premium, false) AS is_premium
       FROM users u
       LEFT JOIN profiles p ON p.id = u.id
      WHERE u.id = $1`,
    [userId],
  );
  return res.rows[0] || null;
}

/**
 * Serializes billing operations of one user across processes for the rest of
 * the current transaction.
 *
 * @param {import('pg').PoolClient} client
 * @param {string} userId
 */
export async function lockUser(client, userId) {
  await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('billing:' || $1, 0))`, [userId]);
}

/**
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<string | null>}
 */
export async function findCustomerId(db, userId) {
  const res = await db.query('SELECT stripe_customer_id FROM stripe_customers WHERE user_id = $1', [userId]);
  return res.rows[0]?.stripe_customer_id ?? null;
}

/**
 * @param {Queryable} db
 * @param {string} customerId
 * @returns {Promise<string | null>}
 */
export async function findUserIdByCustomer(db, customerId) {
  const res = await db.query('SELECT user_id FROM stripe_customers WHERE stripe_customer_id = $1', [customerId]);
  return res.rows[0]?.user_id ?? null;
}

/**
 * @param {Queryable} db
 * @param {{ userId: string, customerId: string, livemode: boolean }} row
 */
export async function upsertCustomer(db, { userId, customerId, livemode }) {
  await db.query(
    `INSERT INTO stripe_customers (user_id, stripe_customer_id, livemode)
     VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE
       SET stripe_customer_id = EXCLUDED.stripe_customer_id,
           livemode = EXCLUDED.livemode,
           updated_at = now()`,
    [userId, customerId, livemode],
  );
}

/**
 * @param {Queryable} db
 * @param {string} userId
 */
export async function findActiveSubscription(db, userId) {
  const res = await db.query(
    `SELECT stripe_subscription_id, plan, status, cancel_at_period_end, current_period_end
       FROM stripe_subscriptions
      WHERE user_id = $1 AND status = ANY($2::text[])
      ORDER BY current_period_end DESC NULLS LAST
      LIMIT 1`,
    [userId, PREMIUM_STATUSES],
  );
  return res.rows[0] || null;
}

/**
 * @param {Queryable} db
 * @param {string} userId
 */
export async function findLatestSubscription(db, userId) {
  const res = await db.query(
    `SELECT stripe_subscription_id, plan, status, cancel_at_period_end, current_period_end
       FROM stripe_subscriptions
      WHERE user_id = $1
      ORDER BY (status = ANY($2::text[])) DESC, updated_at DESC
      LIMIT 1`,
    [userId, PREMIUM_STATUSES],
  );
  return res.rows[0] || null;
}

/**
 * Stores a Stripe subscription snapshot unless a newer one is already stored.
 *
 * @param {Queryable} db
 * @param {{
 *   subscriptionId: string, userId: string, customerId: string, priceId: string | null,
 *   plan: string | null, status: string, cancelAtPeriodEnd: boolean,
 *   currentPeriodStart: Date | null, currentPeriodEnd: Date | null, canceledAt: Date | null,
 *   livemode: boolean, snapshotAt: Date
 * }} s
 */
export async function upsertSubscription(db, s) {
  await db.query(
    `INSERT INTO stripe_subscriptions (
       stripe_subscription_id, user_id, stripe_customer_id, stripe_price_id, plan, status,
       cancel_at_period_end, current_period_start, current_period_end, canceled_at,
       livemode, stripe_snapshot_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT (stripe_subscription_id) DO UPDATE
       SET user_id = EXCLUDED.user_id,
           stripe_customer_id = EXCLUDED.stripe_customer_id,
           stripe_price_id = EXCLUDED.stripe_price_id,
           plan = EXCLUDED.plan,
           status = EXCLUDED.status,
           cancel_at_period_end = EXCLUDED.cancel_at_period_end,
           current_period_start = EXCLUDED.current_period_start,
           current_period_end = EXCLUDED.current_period_end,
           canceled_at = EXCLUDED.canceled_at,
           livemode = EXCLUDED.livemode,
           stripe_snapshot_at = EXCLUDED.stripe_snapshot_at,
           updated_at = now()
     WHERE stripe_subscriptions.stripe_snapshot_at <= EXCLUDED.stripe_snapshot_at`,
    [
      s.subscriptionId, s.userId, s.customerId, s.priceId, s.plan, s.status,
      s.cancelAtPeriodEnd, s.currentPeriodStart, s.currentPeriodEnd, s.canceledAt,
      s.livemode, s.snapshotAt,
    ],
  );
}

/**
 * Recomputes profiles.is_premium from active subscriptions and the email
 * allowlist. Returns the new value.
 *
 * @param {Queryable} db
 * @param {string} userId
 * @returns {Promise<boolean>}
 */
export async function syncPremium(db, userId) {
  const res = await db.query(
    `WITH verdict AS (
       SELECT EXISTS (
                SELECT 1 FROM stripe_subscriptions s
                 WHERE s.user_id = $1 AND s.status = ANY($2::text[])
              )
           OR EXISTS (
                SELECT 1 FROM users u
                  JOIN premium_email_allowlist a ON lower(a.email) = lower(u.email)
                 WHERE u.id = $1
              ) AS premium
     )
     UPDATE profiles p
        SET is_premium = verdict.premium
       FROM verdict
      WHERE p.id = $1
     RETURNING p.is_premium`,
    [userId, PREMIUM_STATUSES],
  );
  return res.rows[0]?.is_premium ?? false;
}

/**
 * Claims a webhook event. Returns false when it was already processed.
 * A concurrent delivery of the same event blocks here until the first
 * transaction ends, then sees the conflict.
 *
 * @param {import('pg').PoolClient} client
 * @param {{ id: string, type: string, livemode: boolean }} event
 * @returns {Promise<boolean>}
 */
export async function claimEvent(client, event) {
  const res = await client.query(
    `INSERT INTO stripe_webhook_events (event_id, event_type, livemode)
     VALUES ($1, $2, $3)
     ON CONFLICT (event_id) DO NOTHING
     RETURNING event_id`,
    [event.id, event.type, event.livemode],
  );
  return res.rowCount === 1;
}

/**
 * @param {Queryable} db
 * @param {{
 *   userId: string | null, customerId: string | null, invoiceId?: string | null,
 *   checkoutSessionId?: string | null, subscriptionId: string | null,
 *   amountCents: number | null, currency: string | null, status: string,
 *   livemode: boolean, paidAt: Date | null
 * }} p
 */
export async function recordPayment(db, p) {
  const conflictTarget = p.invoiceId ? 'stripe_invoice_id' : 'stripe_checkout_session_id';
  await db.query(
    `INSERT INTO stripe_payments (
       user_id, stripe_customer_id, stripe_invoice_id, stripe_checkout_session_id,
       stripe_subscription_id, amount_cents, currency, status, livemode, paid_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (${conflictTarget}) DO UPDATE
       SET status = EXCLUDED.status,
           amount_cents = EXCLUDED.amount_cents,
           currency = EXCLUDED.currency,
           paid_at = COALESCE(EXCLUDED.paid_at, stripe_payments.paid_at),
           user_id = COALESCE(EXCLUDED.user_id, stripe_payments.user_id),
           updated_at = now()`,
    [
      p.userId, p.customerId, p.invoiceId ?? null, p.checkoutSessionId ?? null,
      p.subscriptionId, p.amountCents, p.currency, p.status, p.livemode, p.paidAt,
    ],
  );
}
