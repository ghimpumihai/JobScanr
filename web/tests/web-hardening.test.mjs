// Small web hardening rules: redirect targets, description path segments, security headers, protected-route gate.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
after(() => vite.close());
const { sameSitePath } = await vite.ssrLoadModule('/src/lib/safeUrl.ts');
const { fetchDescription } = await vite.ssrLoadModule('/src/lib/server/description.ts');
const { handle } = await vite.ssrLoadModule('/src/hooks.server.ts');

const ORIGIN = 'https://app.example';

test('sameSitePath: only paths on this origin, however a browser would parse them', () => {
  for (const ok of ['/inbox', '/settings?tab=cv', '/inbox#top']) assert.equal(sameSitePath(ok, ORIGIN), ok);
  for (const bad of [null, '', 'inbox', '//evil.example', '/\\evil.example', 'https://evil.example', '/%09/evil.example'.replace('%09', '\t'), '/\n/evil.example', '/ /evil.example', '/\u0000x'])
    assert.equal(sameSitePath(bad, ORIGIN), '/inbox', JSON.stringify(bad));
});

test('description: dot-only path segments are refused, so a stored id cannot rewrite the path', async () => {
  const calls = [];
  const fakeFetch = async (url) => (calls.push(url), Response.json({}));
  for (const [platform, ident, ext] of [['lever', '..', 'abc'], ['lever', 'acme', '..'], ['ashby', '.', 'abc'], ['smartrecruiters', 'acme', '..']])
    assert.equal(await fetchDescription(platform, ident, ext, fakeFetch), null, `${platform} ${ident} ${ext}`);
  assert.deepEqual(calls, []);
});

function event(path, { cookie = '', routeId = null, protocol = 'http:' } = {}) {
  const cookies = new Map();
  const url = new URL(`${protocol}//localhost${path}`);
  const headers = {};
  return {
    url,
    route: { id: routeId },
    locals: {},
    request: new Request(url, { headers: cookie ? { cookie } : {} }),
    cookies: { get: (k) => cookies.get(k), set: (k, v) => cookies.set(k, v), delete: (k) => cookies.delete(k), getAll: () => [] },
    setHeaders: (h) => Object.assign(headers, h),
    _headers: headers
  };
}
const resolve = async () => new Response('ok');

test('hook: the protected-route gate sees the decoded path and the (app) route group', async () => {
  // Supabase cannot answer here (no network in the unit test), so a signed-out visitor must be sent to /login.
  const ev = event('/%69nbox', { routeId: '/(app)/inbox' });
  ev.locals.supabase = undefined;
  await assert.rejects(handle({ event: ev, resolve }), (e) => e.status === 303 && e.location === '/login');
  const ev2 = event('/settings', { routeId: '/(app)/settings' });
  await assert.rejects(handle({ event: ev2, resolve }), (e) => e.status === 303 && e.location === '/login');
});

test('hook: the old GET /?logout=true no longer exists, and responses carry security headers', async () => {
  const ev = event('/login?logout=true', { routeId: '/(auth)/login' });
  const res = await handle({ event: ev, resolve });
  assert.equal(res.status, 200); // no redirect, no mask cookie
  assert.equal(ev.cookies.get('jobscanr_logged_out'), undefined);
  assert.equal(ev._headers['x-frame-options'], 'DENY');
  assert.equal(ev._headers['content-security-policy'], "frame-ancestors 'none'");
  assert.equal(ev._headers['x-content-type-options'], 'nosniff');
  assert.equal(ev._headers['strict-transport-security'], undefined); // http: local dev
  const secure = event('/login', { routeId: '/(auth)/login', protocol: 'https:' });
  await handle({ event: secure, resolve });
  assert.match(secure._headers['strict-transport-security'], /max-age=\d+/);
});

test('cookies: Secure follows the real protocol, so http://127.0.0.1 keeps the demo cookie and https stays Secure', async () => {
  const { sessionCookie, flagCookie } = await vite.ssrLoadModule('/src/lib/cookies.ts');
  for (const [u, secure] of [['http://127.0.0.1:5173/login', false], ['http://localhost:5173/', false], ['https://app.example/', true]]) {
    assert.equal(sessionCookie(new URL(u)).secure, secure, u);
    assert.equal(flagCookie(new URL(u)).secure, secure, u);
  }
  assert.equal(sessionCookie(new URL('https://app.example/')).httpOnly, true);
});
