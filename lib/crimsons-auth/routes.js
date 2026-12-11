import * as defaultAuthService from './auth.js';
import { isDatabaseConfigured } from './db.js';

const SESSION_TTL_SECONDS = 30 * 24 * 3600;
const MAX_BODY_BYTES = 64 * 1024;

const ROUTE_PREFIXES = ['/auth/v1/', '/api/auth/', '/rest/v1/'];

/**
 * Self-hosted Supabase-compatible auth API used by the Crimsons desktop app
 * (VITE_SUPABASE_URL points to this store).
 */
export function createCrimsonsAuthHandler({
  authService = defaultAuthService,
  isConfigured = defaultIsConfigured,
} = {}) {
  const routes = [
    { method: 'POST', paths: ['/api/auth/signup', '/auth/v1/signup'], run: handleSignup },
    { method: 'POST', paths: ['/api/auth/verify', '/auth/v1/verify'], run: handleVerify },
    { method: 'POST', paths: ['/api/auth/resend-code', '/auth/v1/resend-code'], run: handleResendCode },
    { method: 'POST', paths: ['/api/auth/recover', '/auth/v1/recover'], run: handleRecover },
    { method: 'POST', paths: ['/api/auth/reset-password', '/auth/v1/reset-password'], run: handleResetPassword },
    { method: 'POST', paths: ['/api/auth/change-password', '/auth/v1/change-password'], run: handleChangePassword },
    { method: 'POST', paths: ['/api/auth/login', '/auth/v1/token'], run: handleToken },
    { method: 'GET', paths: ['/api/auth/me', '/auth/v1/user'], run: handleCurrentUser },
    { method: 'GET', paths: ['/rest/v1/profiles'], run: handleProfiles },
  ];

  async function handle(req, res, url) {
    const pathname = url.pathname;
    if (!ROUTE_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return false;

    if (req.method === 'OPTIONS') {
      setCorsHeaders(res, req);
      res.writeHead(204);
      res.end();
      return true;
    }

    const route = routes.find((r) => r.method === req.method && r.paths.includes(pathname));
    if (!route) {
      sendJson(res, 404, { error: 'not_found', message: 'Unknown auth endpoint.' }, req);
      return true;
    }

    if (!isConfigured()) {
      sendJson(res, 503, {
        error: 'auth_unavailable',
        message: 'Authentication service is not configured.',
      }, req);
      return true;
    }

    try {
      await route.run({ req, res, url, authService });
    } catch (err) {
      console.error(`[AUTH] ${req.method} ${pathname} failed:`, err.message);
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'server_error', message: 'Internal error.' }, req);
      }
    }
    return true;
  }

  return { handle };
}

function defaultIsConfigured() {
  return isDatabaseConfigured() && (process.env.JWT_SECRET || '').length >= 32;
}

async function handleSignup({ req, res, authService }) {
  const body = await readJsonBody(req);
  try {
    const result = await authService.signup(body.email, body.password);
    if (result.requires_verification) {
      return sendJson(res, 200, {
        requires_verification: true,
        email: result.email,
        message: 'Code de confirmation envoyé par email.',
      }, req);
    }
    return sendJson(res, 200, buildSessionResponse(result), req);
  } catch (err) {
    console.log('[SIGNUP ERR] ' + err.message);
    return sendJson(res, 400, errorBody('invalid_grant', err.message), req);
  }
}

async function handleVerify({ req, res, authService }) {
  const body = await readJsonBody(req);
  try {
    const result = await authService.verifyCode(body.email, body.code);
    return sendJson(res, 200, buildSessionResponse(result), req);
  } catch (err) {
    console.log('[VERIFY ERR] ' + err.message);
    return sendJson(res, 400, errorBody('invalid_code', err.message), req);
  }
}

async function handleResendCode({ req, res, authService }) {
  const body = await readJsonBody(req);
  try {
    await authService.resendVerificationCode(body.email);
    return sendJson(res, 200, { success: true, message: 'Nouveau code envoyé par email.' }, req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, message: err.message }, req);
  }
}

async function handleRecover({ req, res, authService }) {
  const body = await readJsonBody(req);
  try {
    await authService.requestPasswordReset(body.email);
    return sendJson(res, 200, {
      success: true,
      message: 'Code de réinitialisation envoyé si le compte existe.',
    }, req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, message: err.message }, req);
  }
}

async function handleResetPassword({ req, res, authService }) {
  const body = await readJsonBody(req);
  try {
    const result = await authService.resetPasswordWithCode(
      body.email,
      body.code,
      body.password || body.new_password,
    );
    return sendJson(res, 200, buildSessionResponse(result), req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, message: err.message }, req);
  }
}

async function handleChangePassword({ req, res, authService }) {
  const payload = authService.verifyJwt(readBearerToken(req));
  if (!payload) {
    return sendJson(res, 401, { error: 'Non autorisé', message: 'Session invalide ou expirée.' }, req);
  }
  const body = await readJsonBody(req);
  try {
    await authService.changePassword(payload.sub, body.old_password, body.new_password || body.password);
    return sendJson(res, 200, { success: true, message: 'Mot de passe modifié avec succès.' }, req);
  } catch (err) {
    return sendJson(res, 400, { error: err.message, message: err.message }, req);
  }
}

async function handleToken({ req, res, url, authService }) {
  const body = await readJsonBody(req);
  const grantType = url.searchParams.get('grant_type') || body.grant_type;

  if (grantType === 'refresh_token' || body.refresh_token) {
    const payload = authService.verifyJwt(body.refresh_token);
    if (!payload) {
      return sendJson(res, 400, errorBody('invalid_grant', 'Invalid refresh token'), req);
    }
    const profile = await authService.getProfile(payload.sub);
    if (!profile) {
      return sendJson(res, 400, errorBody('invalid_grant', 'Invalid refresh token'), req);
    }
    const isPremium = profile.is_premium ?? false;
    const freshToken = authService.signJwt({ sub: payload.sub, email: payload.email, is_premium: isPremium });
    return sendJson(res, 200, {
      access_token: freshToken,
      refresh_token: freshToken,
      expires_in: SESSION_TTL_SECONDS,
      token_type: 'bearer',
      user: formatUserForSupabase({ id: payload.sub, email: payload.email }),
      is_premium: isPremium,
    }, req);
  }

  try {
    const result = await authService.login(body.email, body.password);
    console.log('[LOGIN OK] ' + result.user.email + ' premium=' + result.is_premium);
    return sendJson(res, 200, buildSessionResponse(result), req);
  } catch (err) {
    console.log('[LOGIN ERR] ' + err.message);
    return sendJson(res, 400, {
      ...errorBody(err.code || 'invalid_grant', err.message),
      email: err.email,
    }, req);
  }
}

async function handleCurrentUser({ req, res, authService }) {
  const payload = authService.verifyJwt(readBearerToken(req));
  if (!payload) {
    return sendJson(res, 401, errorBody('invalid_token', 'Jeton invalide ou expiré.'), req);
  }
  const profile = await authService.getProfile(payload.sub);
  return sendJson(res, 200, {
    ...formatUserForSupabase({ id: payload.sub, email: payload.email }),
    profile,
    is_premium: profile?.is_premium ?? payload.is_premium ?? false,
  }, req);
}

/**
 * Supabase "profiles" shim used by the desktop app (entitlement check).
 * A caller can only read its own profile.
 */
async function handleProfiles({ req, res, url, authService }) {
  const payload = authService.verifyJwt(readBearerToken(req));
  if (!payload) {
    return sendJson(res, 200, [], req);
  }

  const idParam = url.searchParams.get('id');
  const requestedId = idParam && idParam.startsWith('eq.') ? idParam.substring(3) : payload.sub;
  if (requestedId !== payload.sub) {
    return sendJson(res, 200, [], req);
  }

  const profile = await authService.getProfile(payload.sub);
  if (!profile) {
    return sendJson(res, 200, [], req);
  }
  return sendJson(res, 200, [{
    id: profile.id,
    email: profile.email,
    is_premium: profile.is_premium,
    premium_token: profile.premium_token || '',
    updated_at: profile.updated_at,
  }], req);
}

function buildSessionResponse(result) {
  return {
    access_token: result.session.access_token,
    token_type: 'bearer',
    expires_in: SESSION_TTL_SECONDS,
    expires_at: result.session.expires_at,
    refresh_token: result.session.refresh_token,
    user: formatUserForSupabase(result.user),
    is_premium: result.is_premium,
  };
}

function errorBody(code, message) {
  return { error: code, error_description: message, message, msg: message };
}

export function formatUserForSupabase(user) {
  const now = new Date().toISOString();
  return {
    id: user.id,
    aud: 'authenticated',
    role: 'authenticated',
    email: user.email,
    email_confirmed_at: now,
    phone: '',
    confirmed_at: now,
    last_sign_in_at: now,
    app_metadata: { provider: 'email', providers: ['email'] },
    user_metadata: {},
    identities: [
      {
        id: user.id,
        user_id: user.id,
        identity_data: { email: user.email, sub: user.id },
        provider: 'email',
        last_sign_in_at: now,
        created_at: now,
        updated_at: now,
      },
    ],
    created_at: user.created_at || now,
    updated_at: now,
  };
}

function readBearerToken(req) {
  const header = req.headers['authorization'] || '';
  return header.replace(/^Bearer\s+/i, '');
}

function setCorsHeaders(res, req) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  const requested = req?.headers ? req.headers['access-control-request-headers'] : null;
  res.setHeader(
    'Access-Control-Allow-Headers',
    requested || 'Content-Type, Authorization, apikey, x-client-info, x-supabase-api-version, prefer',
  );
  res.setHeader('Access-Control-Expose-Headers', 'Content-Range, X-Total-Count');
}

function sendJson(res, statusCode, data, req) {
  setCorsHeaders(res, req);
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}
