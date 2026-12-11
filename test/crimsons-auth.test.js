import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createCrimsonsAuthHandler } from '../lib/crimsons-auth/routes.js';

const USER = { id: 'user-1', email: 'player@example.test', created_at: '2026-11-21T00:00:00.000Z' };
const VALID_TOKEN = 'valid-token';

function createFakeAuthService() {
  return {
    async login(email, password) {
      if (email === USER.email && password === 'right-password') {
        return {
          user: USER,
          session: { access_token: VALID_TOKEN, refresh_token: VALID_TOKEN, expires_at: 1 },
          is_premium: true,
        };
      }
      throw new Error('Email ou mot de passe incorrect.');
    },
    verifyJwt(token) {
      return token === VALID_TOKEN ? { sub: USER.id, email: USER.email, is_premium: true } : null;
    },
    signJwt() {
      return 'fresh-token';
    },
    async getProfile(id) {
      if (id !== USER.id) return null;
      return { id: USER.id, email: USER.email, is_premium: true, premium_token: 'secret', updated_at: null };
    },
  };
}

describe('crimsons auth HTTP API', () => {
  /** @type {http.Server} */
  let server;
  let baseUrl;
  let configured = true;

  before(async () => {
    const handler = createCrimsonsAuthHandler({
      authService: createFakeAuthService(),
      isConfigured: () => configured,
    });
    server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host}`);
      if (await handler.handle(req, res, url)) return;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>spa</html>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  async function post(path, body) {
    return fetch(baseUrl + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('returns a JSON session for a valid password login', async () => {
    const res = await post('/auth/v1/token?grant_type=password', {
      email: USER.email,
      password: 'right-password',
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    const body = await res.json();
    assert.equal(body.access_token, VALID_TOKEN);
    assert.equal(body.user.email, USER.email);
    assert.equal(body.is_premium, true);
  });

  it('returns a JSON invalid_grant error for a wrong password', async () => {
    const res = await post('/auth/v1/token?grant_type=password', { email: USER.email, password: 'nope' });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, 'invalid_grant');
  });

  it('refreshes a session from a valid refresh token', async () => {
    const res = await post('/auth/v1/token?grant_type=refresh_token', { refresh_token: VALID_TOKEN });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.access_token, 'fresh-token');
  });

  it('never serves the SPA for unknown auth paths', async () => {
    const res = await fetch(baseUrl + '/auth/v1/unknown');
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type'), /application\/json/);
  });

  it('only returns the caller own profile', async () => {
    const own = await fetch(`${baseUrl}/rest/v1/profiles?id=eq.${USER.id}`, {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.equal((await own.json()).length, 1);

    const other = await fetch(`${baseUrl}/rest/v1/profiles?id=eq.someone-else`, {
      headers: { Authorization: `Bearer ${VALID_TOKEN}` },
    });
    assert.deepEqual(await other.json(), []);

    const anonymous = await fetch(`${baseUrl}/rest/v1/profiles?id=eq.${USER.id}`);
    assert.deepEqual(await anonymous.json(), []);
  });

  it('answers 503 JSON when the database is not configured', async () => {
    configured = false;
    try {
      const res = await post('/auth/v1/token?grant_type=password', { email: USER.email, password: 'x' });
      assert.equal(res.status, 503);
      assert.equal((await res.json()).error, 'auth_unavailable');
    } finally {
      configured = true;
    }
  });

  it('answers CORS preflight', async () => {
    const res = await fetch(baseUrl + '/auth/v1/token', { method: 'OPTIONS' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
  });

  it('leaves non-auth paths to the next handler', async () => {
    const res = await fetch(baseUrl + '/plugins/hue');
    assert.equal(await res.text(), '<html>spa</html>');
  });
});
