import Stripe from 'stripe';
import { getPaymentsConfig, validatePaymentsConfig, parsePlan } from './config.js';
import { getPool } from './db.js';
import { bearerToken, verifyAccessToken } from './jwt.js';
import { BillingError, createBillingService } from './service.js';
import { createRateLimiter } from '../hoopslive-obs/rate-limit.js';

const PREFIX = '/api/billing';
const MAX_JSON_BYTES = 16 * 1024;
const MAX_WEBHOOK_BYTES = 1024 * 1024;

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {number} limit
 * @returns {Promise<Buffer>}
 */
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new BillingError(413, 'payload_too_large', 'Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} body
 * @param {Record<string, string>} [headers]
 */
function sendJson(res, status, body, headers = {}) {
  if (res.headersSent) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(JSON.stringify(body));
}

/**
 * Builds the /api/billing handler. Dependencies can be injected for tests;
 * by default they are built from the environment on first use.
 *
 * @param {{
 *   config?: ReturnType<typeof getPaymentsConfig>,
 *   stripe?: import('stripe').Stripe,
 *   db?: import('pg').Pool,
 *   logger?: Pick<Console, 'info' | 'warn' | 'error'>,
 * }} [deps]
 */
export function createBillingHandler(deps = {}) {
  const config = deps.config ?? getPaymentsConfig();
  const logger = deps.logger ?? console;
  const problems = validatePaymentsConfig(config);
  const limiter = createRateLimiter({ max: config.rateLimitMax, windowMs: config.rateLimitWindowMs });

  if (problems.length > 0) {
    if (config.enabled) logger.error(`[billing] disabled: ${problems.join('; ')}`);
  }

  /** @type {ReturnType<typeof createBillingService> | null} */
  let service = null;
  /** @type {import('stripe').Stripe | null} */
  let stripe = null;

  function getStripe() {
    stripe ??= deps.stripe ?? new Stripe(config.secretKey, { maxNetworkRetries: 2, timeout: 15_000 });
    return stripe;
  }

  function getService() {
    service ??= createBillingService({
      stripe: getStripe(),
      db: deps.db ?? getPool(config.databaseUrl),
      config,
      logger,
    });
    return service;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {Record<string, string>}
   */
  function corsHeaders(req) {
    const origin = req.headers.origin;
    if (typeof origin !== 'string' || !config.corsOrigins.includes(origin)) return {};
    return {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    };
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @returns {string}
   */
  function authenticate(req) {
    const token = bearerToken(req.headers.authorization);
    const payload = token ? verifyAccessToken(token, { secret: config.jwtSecret, issuer: config.jwtIssuer }) : null;
    if (!payload) throw new BillingError(401, 'unauthorized', 'Missing or invalid access token');
    return payload.sub;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handleWebhook(req, res) {
    const signature = req.headers['stripe-signature'];
    if (typeof signature !== 'string') throw new BillingError(400, 'missing_signature', 'Missing Stripe-Signature');
    const raw = await readRawBody(req, MAX_WEBHOOK_BYTES);

    /** @type {import('stripe').Stripe.Event} */
    let event;
    try {
      event = await getStripe().webhooks.constructEventAsync(raw, signature, config.webhookSecret);
    } catch {
      throw new BillingError(400, 'invalid_signature', 'Invalid Stripe signature');
    }

    const outcome = await getService().handleEvent(event);
    sendJson(res, 200, { received: true, outcome });
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   * @returns {Promise<boolean>} true when the request was handled
   */
  async function handle(req, res, url) {
    if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
    const route = url.pathname.slice(PREFIX.length) || '/';
    const cors = route === '/webhook' ? {} : corsHeaders(req);

    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, cors);
        res.end();
        return true;
      }
      if (problems.length > 0) {
        throw new BillingError(503, 'payments_disabled', 'Payments are not available');
      }

      if (route === '/webhook' && req.method === 'POST') {
        await handleWebhook(req, res);
        return true;
      }

      const userId = authenticate(req);
      const rl = limiter.check(`user:${userId}`);
      if (!rl.ok) {
        sendJson(res, 429, { error: 'rate_limited' }, { ...cors, 'Retry-After': String(rl.retryAfterSec) });
        return true;
      }

      if (route === '/status' && req.method === 'GET') {
        sendJson(res, 200, await getService().getStatus(userId), cors);
      } else if (route === '/checkout' && req.method === 'POST') {
        const raw = await readRawBody(req, MAX_JSON_BYTES);
        /** @type {any} */
        let body;
        try {
          body = raw.length > 0 ? JSON.parse(raw.toString('utf8')) : {};
        } catch {
          throw new BillingError(400, 'invalid_json', 'Invalid JSON body');
        }
        const plan = parsePlan(body?.plan);
        if (!plan) throw new BillingError(400, 'unknown_plan', 'Unknown or unavailable plan');
        sendJson(res, 200, await getService().createCheckoutSession(userId, plan), cors);
      } else if (route === '/portal' && req.method === 'POST') {
        sendJson(res, 200, await getService().createPortalSession(userId), cors);
      } else {
        sendJson(res, 404, { error: 'not_found' }, cors);
      }
    } catch (err) {
      if (err instanceof BillingError) {
        sendJson(res, err.status, { error: err.code, message: err.message }, cors);
      } else {
        // Non-2xx on the webhook makes Stripe retry; the event row was rolled back.
        logger.error('[billing] unexpected error:', err instanceof Error ? err.message : err);
        sendJson(res, 500, { error: 'internal_error' }, cors);
      }
    }
    return true;
  }

  return { handle };
}
