import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyAccessToken, bearerToken } from '../lib/payments/jwt.js';
import { getPaymentsConfig, validatePaymentsConfig, parsePlan, planFromPriceId } from '../lib/payments/config.js';

const SECRET = 'x'.repeat(48);
const ISSUER = 'https://store.hoopslive.ch';

function sign(payload, { secret = SECRET, alg = 'HS256' } = {}) {
  const h = Buffer.from(JSON.stringify({ alg, typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const s = crypto.createHmac('sha256', secret).update(`${h}.${p}`).digest('base64url');
  return `${h}.${p}.${s}`;
}

const future = () => Math.floor(Date.now() / 1000) + 3600;

describe('billing access token', () => {
  it('accepts a valid token', () => {
    const payload = verifyAccessToken(sign({ sub: 'u1', exp: future(), iss: ISSUER }), { secret: SECRET, issuer: ISSUER });
    assert.equal(payload?.sub, 'u1');
  });

  it('rejects a forged, expired, foreign or alg-swapped token', () => {
    const opts = { secret: SECRET, issuer: ISSUER };
    assert.equal(verifyAccessToken(sign({ sub: 'u1', exp: future(), iss: ISSUER }, { secret: 'y'.repeat(48) }), opts), null);
    assert.equal(verifyAccessToken(sign({ sub: 'u1', exp: 1, iss: ISSUER }), opts), null);
    assert.equal(verifyAccessToken(sign({ sub: 'u1', iss: ISSUER }), opts), null);
    assert.equal(verifyAccessToken(sign({ sub: 'u1', exp: future(), iss: 'https://evil.test' }), opts), null);
    assert.equal(verifyAccessToken(sign({ sub: 'u1', exp: future(), iss: ISSUER }, { alg: 'none' }), opts), null);
    assert.equal(verifyAccessToken('a.b', opts), null);
  });

  it('parses bearer headers strictly', () => {
    assert.equal(bearerToken('Bearer abc'), 'abc');
    assert.equal(bearerToken('Basic abc'), null);
    assert.equal(bearerToken(undefined), null);
  });
});

describe('billing config', () => {
  const base = {
    PAYMENTS_ENABLED: 'true',
    STRIPE_SECRET_KEY: 'sk_test_123',
    STRIPE_WEBHOOK_SECRET: 'whsec_123',
    STRIPE_PRICE_PREMIUM_MONTHLY: 'price_m',
    JWT_SECRET: SECRET,
    DATABASE_URL: 'postgres://localhost/x',
  };

  it('accepts a complete test configuration', () => {
    assert.deepEqual(validatePaymentsConfig(getPaymentsConfig(base)), []);
  });

  it('is disabled by default', () => {
    assert.ok(validatePaymentsConfig(getPaymentsConfig({})).length > 0);
  });

  it('refuses live keys unless explicitly allowed', () => {
    const live = { ...base, STRIPE_SECRET_KEY: 'sk_live_123' };
    assert.ok(validatePaymentsConfig(getPaymentsConfig(live)).some((e) => e.includes('live')));
    assert.deepEqual(validatePaymentsConfig(getPaymentsConfig({ ...live, STRIPE_LIVE_ENABLED: 'true' })), []);
  });

  it('refuses the legacy default JWT secret', () => {
    const cfg = getPaymentsConfig({ ...base, JWT_SECRET: 'crimsons-vps-jwt-secret-key-change-in-prod' });
    assert.ok(validatePaymentsConfig(cfg).some((e) => e.includes('JWT_SECRET')));
  });

  it('maps plans and prices', () => {
    assert.equal(parsePlan('premium_monthly'), 'premium_monthly');
    assert.equal(parsePlan('toString'), null);
    assert.equal(planFromPriceId('price_m', { premium_monthly: 'price_m' }), 'premium_monthly');
    assert.equal(planFromPriceId('price_x', { premium_monthly: 'price_m' }), null);
  });
});

describe('billing and auth token compatibility', () => {
  it('accepts tokens signed by the Crimsons auth backend', async () => {
    const previous = process.env.JWT_SECRET;
    process.env.JWT_SECRET = SECRET;
    try {
      const { signJwt } = await import('../lib/crimsons-auth/auth.js');
      const token = signJwt({ sub: 'user-1', email: 'a@test.ch' });
      assert.equal(verifyAccessToken(token, { secret: SECRET, issuer: ISSUER })?.sub, 'user-1');
    } finally {
      if (previous === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = previous;
    }
  });
});
