/**
 * Billing configuration, read from the environment on every call so tests and
 * hot env changes behave predictably. Payments are fail-closed: any missing
 * mandatory value keeps the billing API disabled.
 */

const DEFAULT_CORS_ORIGINS = [
  'tauri://localhost',
  'http://tauri.localhost',
  'https://tauri.localhost',
];

/** Known insecure fallback used by the legacy auth backend; never accepted here. */
const FORBIDDEN_JWT_SECRETS = new Set(['crimsons-vps-jwt-secret-key-change-in-prod']);

export const PLANS = Object.freeze({
  premium_monthly: 'STRIPE_PRICE_PREMIUM_MONTHLY',
  premium_yearly: 'STRIPE_PRICE_PREMIUM_YEARLY',
});

/**
 * @param {string | undefined} value
 * @param {boolean} [fallback]
 */
export function parseBool(value, fallback = false) {
  if (value == null || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/**
 * @param {string | undefined} value
 * @returns {string[]}
 */
function parseCsv(value) {
  return (value || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 */
export function getPaymentsConfig(env = process.env) {
  const prices = {};
  for (const [plan, key] of Object.entries(PLANS)) {
    if (env[key]) prices[plan] = env[key].trim();
  }
  const extraOrigins = parseCsv(env.BILLING_CORS_ORIGINS);

  return {
    enabled: parseBool(env.PAYMENTS_ENABLED, false),
    liveEnabled: parseBool(env.STRIPE_LIVE_ENABLED, false),
    secretKey: (env.STRIPE_SECRET_KEY || '').trim(),
    webhookSecret: (env.STRIPE_WEBHOOK_SECRET || '').trim(),
    /** @type {Record<string, string>} */
    prices,
    jwtSecret: env.JWT_SECRET || '',
    jwtIssuer: env.JWT_ISSUER || 'https://store.hoopslive.ch',
    databaseUrl: env.DATABASE_URL || '',
    publicBaseUrl: (env.BILLING_PUBLIC_BASE_URL || 'https://store.hoopslive.ch').replace(/\/+$/, ''),
    successPath: env.CHECKOUT_SUCCESS_PATH || '/billing/success',
    cancelPath: env.CHECKOUT_CANCEL_PATH || '/billing/cancel',
    corsOrigins: extraOrigins.length > 0 ? extraOrigins : DEFAULT_CORS_ORIGINS,
    rateLimitMax: Number.parseInt(env.BILLING_RATE_LIMIT_MAX || '20', 10),
    rateLimitWindowMs: Number.parseInt(env.BILLING_RATE_LIMIT_WINDOW_MS || '60000', 10),
  };
}

/**
 * Returns the list of problems preventing payments from running. An empty list
 * means the configuration is usable.
 *
 * @param {ReturnType<typeof getPaymentsConfig>} cfg
 * @returns {string[]}
 */
export function validatePaymentsConfig(cfg) {
  const errors = [];
  if (!cfg.enabled) errors.push('PAYMENTS_ENABLED is not true');

  const isLive = cfg.secretKey.startsWith('sk_live_') || cfg.secretKey.startsWith('rk_live_');
  const isTest = cfg.secretKey.startsWith('sk_test_') || cfg.secretKey.startsWith('rk_test_');
  if (!cfg.secretKey) errors.push('STRIPE_SECRET_KEY is missing');
  else if (!isLive && !isTest) errors.push('STRIPE_SECRET_KEY has an unexpected format');
  else if (isLive && !cfg.liveEnabled) errors.push('live Stripe key refused while STRIPE_LIVE_ENABLED is not true');

  if (!cfg.webhookSecret.startsWith('whsec_')) errors.push('STRIPE_WEBHOOK_SECRET is missing or invalid');
  if (Object.keys(cfg.prices).length === 0) errors.push('no STRIPE_PRICE_* configured');
  if (cfg.jwtSecret.length < 32 || FORBIDDEN_JWT_SECRETS.has(cfg.jwtSecret)) {
    errors.push('JWT_SECRET is missing, too short or a known default');
  }
  if (!cfg.databaseUrl) errors.push('DATABASE_URL is missing');
  return errors;
}

/**
 * @param {ReturnType<typeof getPaymentsConfig>} cfg
 */
export function isLiveMode(cfg) {
  return cfg.secretKey.startsWith('sk_live_') || cfg.secretKey.startsWith('rk_live_');
}

/**
 * @param {unknown} raw
 * @returns {keyof typeof PLANS | null}
 */
export function parsePlan(raw) {
  return typeof raw === 'string' && Object.hasOwn(PLANS, raw) ? /** @type {keyof typeof PLANS} */ (raw) : null;
}

/**
 * @param {string} priceId
 * @param {Record<string, string>} prices
 * @returns {string | null}
 */
export function planFromPriceId(priceId, prices) {
  for (const [plan, id] of Object.entries(prices)) {
    if (id === priceId) return plan;
  }
  return null;
}
