/**
 * End-to-end billing tests against a real Postgres.
 * Run with TEST_DATABASE_URL=postgres://... (the database is reset).
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import Stripe from 'stripe';
import { createBillingHandler } from '../lib/payments/routes.js';
import { getPaymentsConfig } from '../lib/payments/config.js';
import * as repo from '../lib/payments/repository.js';

const DATABASE_URL = process.env.TEST_DATABASE_URL;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION = fs.readFileSync(path.resolve(__dirname, '../db/migrations/001_stripe_billing.sql'), 'utf8');

const JWT_SECRET = 'j'.repeat(48);
const WEBHOOK_SECRET = 'whsec_test_secret';
const ISSUER = 'https://store.hoopslive.ch';

const BASE_SCHEMA = `
  DROP SCHEMA public CASCADE;
  CREATE SCHEMA public;
  CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    email text NOT NULL UNIQUE,
    password_hash text NOT NULL DEFAULT '',
    email_verified boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE profiles (
    id uuid PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
    email text,
    is_premium boolean NOT NULL DEFAULT false,
    premium_token text,
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE premium_email_allowlist (email text PRIMARY KEY, note text);
`;

function signToken(sub) {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(
    JSON.stringify({ sub, iss: ISSUER, exp: Math.floor(Date.now() / 1000) + 3600 }),
  ).toString('base64url');
  const s = crypto.createHmac('sha256', JWT_SECRET).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}

/** Minimal in-memory Stripe double; webhook signing uses the real SDK helpers. */
function createFakeStripe() {
  const stripe = new Stripe('sk_test_fake');
  const state = { subscriptions: new Map(), customers: 0, checkoutCalls: [], customerKeys: new Set() };
  stripe.customers.create = async (_params, opts) => {
    state.customerKeys.add(opts?.idempotencyKey);
    state.customers += 1;
    return { id: `cus_${state.customers}` };
  };
  stripe.checkout.sessions.create = async (params, opts) => {
    state.checkoutCalls.push({ params, opts });
    return { id: `cs_${state.checkoutCalls.length}`, url: 'https://checkout.stripe.test/session' };
  };
  stripe.billingPortal.sessions.create = async () => ({ url: 'https://billing.stripe.test/portal' });
  stripe.subscriptions.retrieve = async (id) => {
    const sub = state.subscriptions.get(id);
    if (!sub) throw new Error(`no such subscription ${id}`);
    return structuredClone(sub);
  };
  return { stripe, state };
}

function subscriptionFixture({ id, customer, userId, status, priceId = 'price_monthly' }) {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    object: 'subscription',
    customer,
    status,
    livemode: false,
    cancel_at_period_end: false,
    canceled_at: status === 'canceled' ? now : null,
    metadata: { user_id: userId },
    items: { data: [{ price: { id: priceId }, current_period_start: now, current_period_end: now + 30 * 86400 }] },
  };
}

function eventFixture(type, object, id = `evt_${crypto.randomUUID()}`) {
  return { id, object: 'event', type, livemode: false, created: Math.floor(Date.now() / 1000), data: { object } };
}

describe('billing integration', { skip: !DATABASE_URL && 'TEST_DATABASE_URL not set' }, () => {
  /** @type {pg.Pool} */
  let db;
  /** @type {http.Server} */
  let server;
  let baseUrl;
  let fake;
  let handlerConfig;

  async function start(envOverrides = {}) {
    if (server) await new Promise((r) => server.close(r));
    fake = createFakeStripe();
    handlerConfig = getPaymentsConfig({
      PAYMENTS_ENABLED: 'true',
      STRIPE_SECRET_KEY: 'sk_test_fake',
      STRIPE_WEBHOOK_SECRET: WEBHOOK_SECRET,
      STRIPE_PRICE_PREMIUM_MONTHLY: 'price_monthly',
      STRIPE_PRICE_PREMIUM_YEARLY: 'price_yearly',
      JWT_SECRET,
      DATABASE_URL,
      ...envOverrides,
    });
    const quiet = { info() {}, warn() {}, error() {} };
    const handler = createBillingHandler({ config: handlerConfig, stripe: fake.stripe, db, logger: quiet });
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://localhost');
      if (await handler.handle(req, res, url)) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  }

  async function sendEvent(event, { signature } = {}) {
    const payload = JSON.stringify(event);
    const header = signature ?? fake.stripe.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
    const res = await fetch(`${baseUrl}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Stripe-Signature': header },
      body: payload,
    });
    return { status: res.status, body: await res.json() };
  }

  async function createUser(email, { verified = true } = {}) {
    const res = await db.query('INSERT INTO users (email, email_verified) VALUES ($1, $2) RETURNING id', [email, verified]);
    await db.query('INSERT INTO profiles (id, email) VALUES ($1, $2)', [res.rows[0].id, email]);
    return res.rows[0].id;
  }

  async function isPremium(userId) {
    return (await db.query('SELECT is_premium FROM profiles WHERE id = $1', [userId])).rows[0].is_premium;
  }

  before(async () => {
    db = new pg.Pool({ connectionString: DATABASE_URL, max: 10 });
  });

  beforeEach(async () => {
    await db.query(BASE_SCHEMA);
    await db.query(MIGRATION);
    await db.query(MIGRATION); // migration must be re-runnable
    await start();
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await db.end();
  });

  it('rejects webhooks with an invalid signature', async () => {
    const { status } = await sendEvent(eventFixture('invoice.paid', {}), { signature: 't=1,v1=deadbeef' });
    assert.equal(status, 400);
  });

  it('grants premium on checkout completion exactly once', async () => {
    const userId = await createUser('a@test.ch');
    fake.state.subscriptions.set('sub_1', subscriptionFixture({ id: 'sub_1', customer: 'cus_x', userId, status: 'active' }));
    const event = eventFixture('checkout.session.completed', {
      id: 'cs_done', object: 'checkout.session', mode: 'subscription', customer: 'cus_x',
      subscription: 'sub_1', client_reference_id: userId, amount_total: 990, currency: 'chf', payment_status: 'paid',
    });

    const first = await sendEvent(event);
    assert.equal(first.body.outcome, 'processed');
    assert.equal(await isPremium(userId), true);

    const replay = await sendEvent(event);
    assert.equal(replay.body.outcome, 'duplicate');
    const payments = await db.query('SELECT count(*)::int AS n FROM stripe_payments');
    assert.equal(payments.rows[0].n, 1);
    const customers = await db.query('SELECT stripe_customer_id FROM stripe_customers WHERE user_id = $1', [userId]);
    assert.equal(customers.rows[0].stripe_customer_id, 'cus_x');
  });

  it('processes concurrent deliveries of one event once', async () => {
    const userId = await createUser('c@test.ch');
    fake.state.subscriptions.set('sub_c', subscriptionFixture({ id: 'sub_c', customer: 'cus_c', userId, status: 'active' }));
    const event = eventFixture('customer.subscription.created', { id: 'sub_c', object: 'subscription', customer: 'cus_c' });
    const results = await Promise.all(Array.from({ length: 5 }, () => sendEvent(event)));
    const outcomes = results.map((r) => r.body.outcome).sort();
    assert.deepEqual(outcomes, ['duplicate', 'duplicate', 'duplicate', 'duplicate', 'processed']);
    assert.equal(await isPremium(userId), true);
  });

  it('revokes premium on cancellation but keeps allowlisted users premium', async () => {
    const userId = await createUser('b@test.ch');
    const vipId = await createUser('vip@test.ch');
    await db.query(`INSERT INTO premium_email_allowlist (email) VALUES ('vip@test.ch')`);

    for (const [uid, sub, cus] of [[userId, 'sub_b', 'cus_b'], [vipId, 'sub_v', 'cus_v']]) {
      fake.state.subscriptions.set(sub, subscriptionFixture({ id: sub, customer: cus, userId: uid, status: 'active' }));
      await sendEvent(eventFixture('customer.subscription.created', { id: sub, customer: cus }));
      assert.equal(await isPremium(uid), true);
      fake.state.subscriptions.set(sub, subscriptionFixture({ id: sub, customer: cus, userId: uid, status: 'canceled' }));
      await sendEvent(eventFixture('customer.subscription.deleted', { id: sub, customer: cus }));
    }
    assert.equal(await isPremium(userId), false);
    assert.equal(await isPremium(vipId), true);
  });

  it('records paid invoices once and resyncs the subscription', async () => {
    const userId = await createUser('inv@test.ch');
    fake.state.subscriptions.set('sub_i', subscriptionFixture({ id: 'sub_i', customer: 'cus_i', userId, status: 'active' }));
    const invoice = {
      id: 'in_1', object: 'invoice', customer: 'cus_i', amount_paid: 990, currency: 'chf',
      parent: { subscription_details: { subscription: 'sub_i' } }, status_transitions: { paid_at: 1_800_000_000 },
    };
    await sendEvent(eventFixture('invoice.paid', invoice));
    await sendEvent(eventFixture('invoice.paid', invoice));
    const rows = await db.query('SELECT status, amount_cents FROM stripe_payments WHERE stripe_invoice_id = $1', ['in_1']);
    assert.equal(rows.rowCount, 1);
    assert.equal(rows.rows[0].status, 'paid');
    assert.equal(await isPremium(userId), true);
  });

  it('ignores stale subscription snapshots', async () => {
    const userId = await createUser('stale@test.ch');
    const base = {
      subscriptionId: 'sub_s', userId, customerId: 'cus_s', priceId: null, plan: null,
      cancelAtPeriodEnd: false, currentPeriodStart: null, currentPeriodEnd: null, canceledAt: null, livemode: false,
    };
    await repo.upsertSubscription(db, { ...base, status: 'canceled', snapshotAt: new Date('2026-12-11T10:00:00Z') });
    await repo.upsertSubscription(db, { ...base, status: 'active', snapshotAt: new Date('2026-12-11T09:00:00Z') });
    const row = await db.query('SELECT status FROM stripe_subscriptions WHERE stripe_subscription_id = $1', ['sub_s']);
    assert.equal(row.rows[0].status, 'canceled');
  });

  it('ignores events whose mode does not match the key', async () => {
    const event = { ...eventFixture('customer.subscription.created', { id: 'sub_live' }), livemode: true };
    const { body } = await sendEvent(event);
    assert.equal(body.outcome, 'ignored');
  });

  it('requires a valid token for checkout', async () => {
    const res = await fetch(`${baseUrl}/api/billing/checkout`, { method: 'POST', body: '{"plan":"premium_monthly"}' });
    assert.equal(res.status, 401);
  });

  it('refuses checkout for unverified emails', async () => {
    const userId = await createUser('unverified@test.ch', { verified: false });
    const res = await fetch(`${baseUrl}/api/billing/checkout`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${signToken(userId)}` },
      body: '{"plan":"premium_monthly"}',
    });
    assert.equal(res.status, 403);
  });

  it('creates one customer under concurrent checkouts and blocks a second subscription', async () => {
    const userId = await createUser('buyer@test.ch');
    const call = () =>
      fetch(`${baseUrl}/api/billing/checkout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${signToken(userId)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'premium_yearly' }),
      });
    const responses = await Promise.all([call(), call(), call()]);
    for (const r of responses) assert.equal(r.status, 200);
    assert.equal(fake.state.customers, 1);
    const sent = fake.state.checkoutCalls[0];
    assert.equal(sent.params.line_items[0].price, 'price_yearly');
    assert.equal(sent.params.client_reference_id, userId);
    assert.match(sent.opts.idempotencyKey, /^crimsons-checkout-/);

    fake.state.subscriptions.set('sub_y', subscriptionFixture({ id: 'sub_y', customer: 'cus_1', userId, status: 'active', priceId: 'price_yearly' }));
    await sendEvent(eventFixture('customer.subscription.created', { id: 'sub_y', customer: 'cus_1' }));
    const again = await call();
    assert.equal(again.status, 409);

    const status = await fetch(`${baseUrl}/api/billing/status`, { headers: { Authorization: `Bearer ${signToken(userId)}` } });
    const body = await status.json();
    assert.equal(body.is_premium, true);
    assert.equal(body.subscription.plan, 'premium_yearly');
  });

  it('answers 503 when payments are disabled', async () => {
    await start({ PAYMENTS_ENABLED: 'false' });
    const res = await fetch(`${baseUrl}/api/billing/status`);
    assert.equal(res.status, 503);
  });
});
