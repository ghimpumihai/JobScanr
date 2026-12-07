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

// #193: onAttempt marks each real transport call, immediately before it, and nothing else.
const attemptCases = [
  { name: 'no key: no request, no attempt', status: 503, attempts: 0, setup: () => delete process.env.GROQ_API_KEY },
  {
    name: 'every model cooling down: no request, no attempt',
    status: 429,
    attempts: 0,
    setup: async () => {
      await redraftDeps.groqCooldowns.throttle(throttle(DEFAULT_MODEL), DEFAULT_MODEL);
      await redraftDeps.groqCooldowns.throttle(throttle(fallback), fallback);
    }
  },
  { name: 'scoped 429 then fallback: two attempts', answer: 'Fallback', attempts: 2, setup: () => queued.push(throttle(DEFAULT_MODEL), ok('Fallback')) },
  { name: 'both models 429: two attempts', status: 429, attempts: 2, setup: () => queued.push(throttle(DEFAULT_MODEL), throttle(fallback)) },
  {
    name: 'transport throws synchronously: one attempt',
    status: 502,
    attempts: 1,
    setup: () => {
      const record = redraftDeps.fetch;
      redraftDeps.fetch = (url, init) => {
        void record(url, init).catch(() => {}); // records the call; its queue is empty on purpose
        throw new TypeError('synthetic synchronous transport failure');
      };
    }
  },
  {
    name: 'transport rejects: one attempt',
    status: 502,
    attempts: 1,
    setup: () => {
      redraftDeps.fetch = async (url, init) => {
        calls.push({ url, init, body: JSON.parse(init.body) });
        throw new TypeError('synthetic transport failure');
      };
    }
  }
];

for (const c of attemptCases) {
  test('onAttempt fires once per transport call: ' + c.name, async (t) => {
    const key = process.env.GROQ_API_KEY;
    t.after(() => (key === undefined ? delete process.env.GROQ_API_KEY : (process.env.GROQ_API_KEY = key)));
    await c.setup();
    let attempts = 0;
    const record = redraftDeps.fetch;
    const seenBefore = []; // attempts counted when each request was made
    redraftDeps.fetch = (url, init) => (seenBefore.push(attempts), record(url, init));
    const run = groq(messages, { onAttempt: () => attempts++ });
    if (c.status) await assert.rejects(run, e => e.status === c.status);
    else assert.equal(await run, c.answer);
    assert.equal(calls.length, c.attempts, 'requests made');
    assert.equal(attempts, c.attempts, 'attempts marked');
    assert.deepEqual(seenBefore, seenBefore.map((_, i) => i + 1), 'each mark comes just before its request');
  });
}
