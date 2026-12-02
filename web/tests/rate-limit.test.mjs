// Request rate limits (lib/server/rateLimit.ts) and how the hook answers once one is used up.
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createServer } from 'vite';

process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
after(() => vite.close());
const { bucketFor, take, LIMITS, resetRateLimits } = await vite.ssrLoadModule('/src/lib/server/rateLimit.ts');
const { handle } = await vite.ssrLoadModule('/src/hooks.server.ts');

beforeEach(() => resetRateLimits());

test('bucketFor: sign-in, the live description and the costly actions have their own limits', () => {
  assert.equal(bucketFor('POST', '/login', 'google'), 'auth');
  assert.equal(bucketFor('GET', '/auth/callback', undefined), 'auth');
  assert.equal(bucketFor('GET', '/login', undefined), 'default');
  assert.equal(bucketFor('GET', '/inbox/description', undefined), 'fetch');
  for (const a of ['uploadCv', 'remoteStart', 'remoteRedraft']) assert.equal(bucketFor('POST', '/inbox', a), 'heavy');
  assert.equal(bucketFor('POST', '/inbox', 'remotePoll'), 'default');
  assert.equal(bucketFor('GET', '/inbox', 'remoteStart'), 'default'); // only a POST runs an action
});

test('take: allows the limit, refuses the next with the seconds left, per key, and resets after the minute', () => {
  const t0 = 1_000_000;
  for (let i = 0; i < LIMITS.auth; i++) assert.equal(take('auth', 'ip:1', t0), 0);
  assert.equal(take('auth', 'ip:1', t0 + 15_000), 45);
  assert.equal(take('auth', 'ip:2', t0), 0); // another client is unaffected
  assert.equal(take('default', 'ip:1', t0), 0); // and so is another bucket
  assert.equal(take('auth', 'ip:1', t0 + 60_000), 0);
});

function event(path, { method = 'GET', action = false, ip = '203.0.113.9' } = {}) {
  const url = new URL(`http://localhost${path}`);
  const headers = action ? { 'x-sveltekit-action': 'true' } : {};
  return {
    url,
    route: { id: null },
    locals: {},
    request: new Request(url, { method, headers }),
    getClientAddress: () => ip,
    cookies: { get: () => undefined, set: () => {}, delete: () => {}, getAll: () => [] },
    setHeaders: () => {}
  };
}
const resolve = async () => new Response('ok');

test('hook: past the limit a page gets 429 with Retry-After, and a form action gets a failure it can show', async () => {
  for (let i = 0; i < LIMITS.auth; i++) await handle({ event: event('/login?/google', { method: 'POST', action: true }), resolve });
  const res = await handle({ event: event('/login?/google', { method: 'POST', action: true }), resolve });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  const body = await res.json();
  assert.equal(body.type, 'failure');
  assert.deepEqual(JSON.parse(body.data), [{ error: 1 }, 'Too many requests. Wait a minute and try again.']);
  // Another address is still served.
  const other = await handle({ event: event('/login?/google', { method: 'POST', action: true, ip: '198.51.100.1' }), resolve });
  assert.equal(other.status, 200);
});
