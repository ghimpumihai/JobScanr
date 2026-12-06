import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createServer } from 'vite';

process.env.SUPABASE_URL = 'https://x.supabase.co';
process.env.SUPABASE_ANON_KEY = 'test-anon-key';
const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
after(() => vite.close());

const { groq, redraftDeps } = await vite.ssrLoadModule('/src/lib/server/remoteApply/redraft.ts');
const { DEFAULT_MODEL, GroqCooldowns } = await vite.ssrLoadModule('/src/lib/server/remoteApply/groqRouting.ts');
const fallback = 'openai/gpt-oss-20b';
const messages = [{ role: 'user', content: 'Synthetic fixture only' }];
const throttle = (model, wait = 60) => Response.json({
  error: { code: 'rate_limit_exceeded', message: ['Rate limit reached for model', model, 'in organization test'].join(' ') }
}, { status: 429, headers: { 'Retry-After': String(wait) } });
const ok = (answer) => Response.json({ choices: [{ message: { content: answer } }] });
let now;
let calls;
let queued;

beforeEach(() => {
  delete process.env.GROQ_MODEL;
  delete process.env.GROQ_FALLBACK_MODEL;
  process.env.GROQ_API_KEY = 'test-key';
  now = 100;
  calls = [];
  queued = [];
  redraftDeps.groqCooldowns = new GroqCooldowns(() => now);
  redraftDeps.fetch = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    assert.ok(queued.length, 'unexpected extra network request');
    return queued.shift();
  };
});

test('same data and key on fallback; resume primary only after its full daily reset', async () => {
  queued.push(throttle(DEFAULT_MODEL, 86400), ok('Fallback'), ok('Still fallback'), ok('Primary'));
  assert.equal(await groq(messages), 'Fallback');
  assert.equal(await groq(messages), 'Still fallback');
  now += 86_400_000;
  assert.equal(await groq(messages), 'Primary');
  assert.deepEqual(calls.map(c => c.body.model), [DEFAULT_MODEL, fallback, fallback, DEFAULT_MODEL]);
  const { model: _a, ...primaryBody } = calls[0].body;
  const { model: _b, ...backupBody } = calls[1].body;
  assert.deepEqual(primaryBody, backupBody);
  assert.equal(calls[0].init.signal, calls[1].init.signal);
  assert.ok(calls.every(c => c.url === 'https://api.groq.com/openai/v1/chat/completions'
    && c.init.headers.Authorization === 'Bearer test-key'));
});

test('both models exhausted returns 429 without sending again', async () => {
  queued.push(throttle(DEFAULT_MODEL), throttle(fallback));
  await assert.rejects(() => groq(messages), e => e.status === 429);
  await assert.rejects(() => groq(messages), e => e.status === 429);
  assert.equal(calls.length, 2);
});

for (const message of ['Too many requests', 'Organization-wide quota for model openai/gpt-oss-120b']) {
  test('shared or unidentified limits stop without routing: ' + message, async () => {
    queued.push(Response.json({ error: { message } }, { status: 429 }));
    await assert.rejects(() => groq(messages), e => e.status === 429);
    await assert.rejects(() => groq(messages), e => e.status === 429);
    assert.equal(calls.length, 1);
  });
}

test('no forwarding on authorization failure or when routing is disabled', async () => {
  queued.push(new Response('', { status: 401 }));
  await assert.rejects(() => groq(messages), e => e.status === 502);
  process.env.GROQ_FALLBACK_MODEL = 'off';
  queued.push(throttle(DEFAULT_MODEL));
  await assert.rejects(() => groq(messages), e => e.status === 429);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.body.model === DEFAULT_MODEL));
});
