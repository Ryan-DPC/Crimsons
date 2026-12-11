import { withTransaction } from './db.js';
import { planFromPriceId } from './config.js';
import * as repo from './repository.js';

export class BillingError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   */
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

/** Checkout idempotency window: a double click inside it reuses the same session. */
const CHECKOUT_IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

/**
 * @param {number | null | undefined} unixSeconds
 * @returns {Date | null}
 */
function toDate(unixSeconds) {
  return typeof unixSeconds === 'number' ? new Date(unixSeconds * 1000) : null;
}

/**
 * @param {string | { id: string } | null | undefined} ref
 * @returns {string | null}
 */
function idOf(ref) {
  if (!ref) return null;
  return typeof ref === 'string' ? ref : ref.id;
}

/**
 * Extracts the subscription id of an invoice across Stripe API versions.
 *
 * @param {any} invoice
 * @returns {string | null}
 */
function subscriptionIdOfInvoice(invoice) {
  return idOf(invoice?.parent?.subscription_details?.subscription) ?? idOf(invoice?.subscription);
}

/**
 * @param {{
 *   stripe: import('stripe').Stripe,
 *   db: import('pg').Pool,
 *   config: ReturnType<typeof import('./config.js').getPaymentsConfig>,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>,
 *   now?: () => number,
 * }} deps
 */
export function createBillingService({ stripe, db, config, logger = console, now = Date.now }) {
  const livemode = config.secretKey.startsWith('sk_live_') || config.secretKey.startsWith('rk_live_');

  /**
   * @param {string} userId
   */
  async function requireUser(userId) {
    const user = await repo.findUser(db, userId);
    if (!user) throw new BillingError(401, 'unknown_user', 'Unknown user');
    if (!user.email_verified) throw new BillingError(403, 'email_not_verified', 'Email not verified');
    return user;
  }

  /**
   * Returns the Stripe customer of a user, creating it once. The advisory lock
   * plus the Stripe idempotency key prevent duplicate customers under races.
   *
   * @param {{ id: string, email: string }} user
   * @returns {Promise<string>}
   */
  async function ensureCustomer(user) {
    const existing = await repo.findCustomerId(db, user.id);
    if (existing) return existing;

    return withTransaction(db, async (client) => {
      await repo.lockUser(client, user.id);
      const again = await repo.findCustomerId(client, user.id);
      if (again) return again;

      const customer = await stripe.customers.create(
        { email: user.email, metadata: { user_id: user.id } },
        { idempotencyKey: `crimsons-customer-${user.id}` },
      );
      await repo.upsertCustomer(client, { userId: user.id, customerId: customer.id, livemode });
      return customer.id;
    });
  }

  /**
   * @param {string} userId
   * @param {string} plan
   * @returns {Promise<{ id: string, url: string }>}
   */
  async function createCheckoutSession(userId, plan) {
    const priceId = config.prices[plan];
    if (!priceId) throw new BillingError(400, 'unknown_plan', 'Unknown or unavailable plan');

    const user = await requireUser(userId);
    const active = await repo.findActiveSubscription(db, user.id);
    if (active) {
      throw new BillingError(409, 'already_subscribed', 'An active subscription already exists; use the billing portal');
    }

    const customerId = await ensureCustomer(user);
    const bucket = Math.floor(now() / CHECKOUT_IDEMPOTENCY_WINDOW_MS);
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'subscription',
        customer: customerId,
        client_reference_id: user.id,
        line_items: [{ price: priceId, quantity: 1 }],
        metadata: { user_id: user.id, plan },
        subscription_data: { metadata: { user_id: user.id, plan } },
        success_url: `${config.publicBaseUrl}${config.successPath}?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${config.publicBaseUrl}${config.cancelPath}`,
        locale: 'auto',
      },
      { idempotencyKey: `crimsons-checkout-${user.id}-${plan}-${bucket}` },
    );
    if (!session.url) throw new BillingError(502, 'stripe_error', 'Stripe returned no checkout URL');
    return { id: session.id, url: session.url };
  }

  /**
   * @param {string} userId
   * @returns {Promise<{ url: string }>}
   */
  async function createPortalSession(userId) {
    const user = await requireUser(userId);
    const customerId = await repo.findCustomerId(db, user.id);
    if (!customerId) throw new BillingError(404, 'no_customer', 'No billing account yet');
    const session = await stripe.billingPortal.sessions.create({
      customer: customerId,
      return_url: `${config.publicBaseUrl}/`,
    });
    return { url: session.url };
  }

  /**
   * @param {string} userId
   */
  async function getStatus(userId) {
    const user = await requireUser(userId);
    const sub = await repo.findLatestSubscription(db, user.id);
    return {
      is_premium: user.is_premium,
      plans: Object.keys(config.prices),
      subscription: sub
        ? {
            plan: sub.plan,
            status: sub.status,
            cancel_at_period_end: sub.cancel_at_period_end,
            current_period_end: sub.current_period_end,
          }
        : null,
    };
  }

  /**
   * Resolves the owner of a Stripe object: our customer mapping first, then
   * the metadata we stamped at checkout.
   *
   * @param {import('pg').PoolClient} client
   * @param {string | null} customerId
   * @param {Record<string, string> | null | undefined} metadata
   * @returns {Promise<string | null>}
   */
  async function resolveUserId(client, customerId, metadata) {
    if (customerId) {
      const mapped = await repo.findUserIdByCustomer(client, customerId);
      if (mapped) return mapped;
    }
    const fromMetadata = metadata?.user_id;
    if (fromMetadata && (await repo.findUser(client, fromMetadata))) return fromMetadata;
    return null;
  }

  /**
   * Fetches the current subscription from Stripe so that out-of-order or
   * replayed events always converge to Stripe's real state.
   *
   * @param {string} subscriptionId
   * @returns {Promise<{ subscription: any, fetchedAt: Date }>}
   */
  async function fetchSubscription(subscriptionId) {
    const fetchedAt = new Date(now());
    const subscription = await stripe.subscriptions.retrieve(subscriptionId);
    return { subscription, fetchedAt };
  }

  /**
   * @param {import('pg').PoolClient} client
   * @param {{ subscription: any, fetchedAt: Date }} snapshot
   * @param {string | null} [knownUserId]
   * @returns {Promise<string | null>} the owner's user id
   */
  async function applySubscription(client, { subscription, fetchedAt }, knownUserId = null) {
    const customerId = idOf(subscription.customer);
    const userId = knownUserId ?? (await resolveUserId(client, customerId, subscription.metadata));
    if (!userId) {
      logger.warn(`[billing] subscription ${subscription.id} has no known owner; ignored`);
      return null;
    }
    if (customerId) {
      const mapped = await repo.findUserIdByCustomer(client, customerId);
      if (!mapped) await repo.upsertCustomer(client, { userId, customerId, livemode: subscription.livemode });
    }

    const item = subscription.items?.data?.[0];
    const priceId = item?.price?.id ?? null;
    await repo.upsertSubscription(client, {
      subscriptionId: subscription.id,
      userId,
      customerId: customerId ?? '',
      priceId,
      plan: priceId ? planFromPriceId(priceId, config.prices) : null,
      status: subscription.status,
      cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
      currentPeriodStart: toDate(item?.current_period_start ?? subscription.current_period_start),
      currentPeriodEnd: toDate(item?.current_period_end ?? subscription.current_period_end),
      canceledAt: toDate(subscription.canceled_at),
      livemode: Boolean(subscription.livemode),
      snapshotAt: fetchedAt,
    });
    return userId;
  }

  /**
   * Loads the Stripe data an event needs before opening the DB transaction,
   * keeping the transaction short.
   *
   * @param {import('stripe').Stripe.Event} event
   */
  async function prefetch(event) {
    const obj = /** @type {any} */ (event.data.object);
    switch (event.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded':
        return obj.mode === 'subscription' && obj.subscription
          ? { snapshot: await fetchSubscription(/** @type {string} */ (idOf(obj.subscription))) }
          : {};
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
      case 'customer.subscription.paused':
      case 'customer.subscription.resumed':
        return { snapshot: await fetchSubscription(obj.id) };
      case 'invoice.paid':
      case 'invoice.payment_failed': {
        const subId = subscriptionIdOfInvoice(obj);
        return subId ? { snapshot: await fetchSubscription(subId) } : {};
      }
      default:
        return null;
    }
  }

  /**
   * Applies a verified Stripe event exactly once.
   *
   * @param {import('stripe').Stripe.Event} event
   * @returns {Promise<'processed' | 'duplicate' | 'ignored'>}
   */
  async function handleEvent(event) {
    if (event.livemode !== livemode) {
      logger.warn(`[billing] event ${event.id} livemode=${event.livemode} does not match key mode; ignored`);
      return 'ignored';
    }
    const fetched = await prefetch(event);
    if (fetched === null) return 'ignored';

    return withTransaction(db, async (client) => {
      if (!(await repo.claimEvent(client, event))) return 'duplicate';

      const obj = /** @type {any} */ (event.data.object);
      /** @type {string | null} */
      let userId = null;

      if (event.type.startsWith('checkout.session.')) {
        userId = await resolveUserId(client, idOf(obj.customer), { user_id: obj.client_reference_id });
        if (fetched.snapshot) userId = await applySubscription(client, fetched.snapshot, userId);
        await repo.recordPayment(client, {
          userId,
          customerId: idOf(obj.customer),
          checkoutSessionId: obj.id,
          subscriptionId: idOf(obj.subscription),
          amountCents: obj.amount_total ?? null,
          currency: obj.currency ?? null,
          status: obj.payment_status ?? 'unknown',
          livemode: event.livemode,
          paidAt: obj.payment_status === 'paid' ? toDate(event.created) : null,
        });
      } else if (event.type.startsWith('invoice.')) {
        if (fetched.snapshot) userId = await applySubscription(client, fetched.snapshot);
        else userId = await resolveUserId(client, idOf(obj.customer), obj.metadata);
        await repo.recordPayment(client, {
          userId,
          customerId: idOf(obj.customer),
          invoiceId: obj.id,
          subscriptionId: subscriptionIdOfInvoice(obj),
          amountCents: event.type === 'invoice.paid' ? obj.amount_paid ?? null : obj.amount_due ?? null,
          currency: obj.currency ?? null,
          status: event.type === 'invoice.paid' ? 'paid' : 'failed',
          livemode: event.livemode,
          paidAt: event.type === 'invoice.paid' ? toDate(obj.status_transitions?.paid_at ?? event.created) : null,
        });
      } else if (fetched.snapshot) {
        userId = await applySubscription(client, fetched.snapshot);
      }

      if (userId) {
        await repo.lockUser(client, userId);
        const premium = await repo.syncPremium(client, userId);
        logger.info(`[billing] ${event.type} ${event.id} -> user ${userId} premium=${premium}`);
      }
      return 'processed';
    });
  }

  return { createCheckoutSession, createPortalSession, getStatus, handleEvent };
}
