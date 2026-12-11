import crypto from 'node:crypto';

/**
 * Verifies an HS256 access token issued by the Crimsons auth backend.
 * Returns the payload, or null when the token is malformed, forged, expired
 * or issued by someone else.
 *
 * @param {string} token
 * @param {{ secret: string, issuer?: string, nowSec?: number }} opts
 * @returns {{ sub: string, email?: string, exp?: number } | null}
 */
export function verifyAccessToken(token, { secret, issuer, nowSec = Math.floor(Date.now() / 1000) }) {
  if (!secret || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, signatureB64] = parts;

  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(headerB64, 'base64url').toString('utf8'));
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!header || header.alg !== 'HS256') return null;

  const expected = crypto.createHmac('sha256', secret).update(`${headerB64}.${payloadB64}`).digest();
  const actual = Buffer.from(signatureB64, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

  if (!payload || typeof payload.sub !== 'string' || payload.sub.length === 0) return null;
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) return null;
  if (issuer && payload.iss !== issuer) return null;
  return payload;
}

/**
 * Extracts the bearer token from an Authorization header.
 *
 * @param {string | string[] | undefined} header
 * @returns {string | null}
 */
export function bearerToken(header) {
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match ? match[1] : null;
}
