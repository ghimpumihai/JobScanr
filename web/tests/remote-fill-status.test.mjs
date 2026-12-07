// Exercise the Fill page's two competing responses. All HTML, actions and the iframe are fixtures; no remote provider.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const LIB = normalizePath(fileURLToPath(new URL('../src/lib', import.meta.url)));
const PAGE = normalizePath(fileURLToPath(new URL('../src/routes/(app)/inbox/fill/+page.svelte', import.meta.url)));
const ORIGIN = 'http://fill-fixture.test';
const ENTRY = 'virtual:fill-status';

const modules = new Map([
  ['$app/forms', 'export const deserialize = JSON.parse;'],
  ['$app/navigation', 'export async function goto() {}'],
  [ENTRY, `
import { mount } from 'svelte';
import Fill from ${JSON.stringify(PAGE)};

window.pending = new Map();
window.fetch = async (url) => {
  const action = url.split('?/')[1];
  const success = (remote) => new Response(JSON.stringify({ type: 'success', data: { remote } }));
  if (action === 'remoteStart') return success({ sessionId: 7, liveViewUrl: location.origin + '/live' });
  if (action !== 'remoteEnd' && action !== 'remotePoll') throw new Error('Unexpected request: ' + action);
  return new Promise((resolve) => window.pending.set(action, (state) => resolve(success({ state }))));
};
const interval = window.setInterval;
window.setInterval = (fn, delay) => {
  if (delay === 5000) {
    window.poll = () => { window.lastPoll = fn(); };
    return 0;
  }
  return interval(fn, delay);
};
mount(Fill, {
  target: document.body,
  props: { data: { role: { id: 8, title: 'Engineer', company_name: 'Acme', url: '/live' }, consent: 'fixture' } }
});
`]
]);

let browser;
let files;
let entry;
before(async () => {
  const out = await build({
    configFile: false,
    root: WEB,
    envDir: false,
    publicDir: false,
    logLevel: 'error',
    css: { postcss: {} },
    resolve: { alias: { $lib: LIB } },
    plugins: [
      svelte({ configFile: false, compilerOptions: { css: 'injected' } }),
      {
        name: 'fill-status-fixture',
        resolveId: (id) => modules.has(id) ? `\0${id}` : null,
        load: (id) => id.startsWith('\0') ? modules.get(id.slice(1)) : null
      }
    ],
    build: { write: false, minify: false, modulePreload: false, rolldownOptions: { input: ENTRY } }
  });
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((bundle) => bundle.output).filter((chunk) => chunk.type === 'chunk');
  entry = chunks.find((chunk) => chunk.isEntry)?.fileName;
  assert.ok(entry);
  files = new Map(chunks.map((chunk) => [`${ORIGIN}/${chunk.fileName}`, chunk.code]));
  browser = await chromium.launch();
});
after(async () => browser?.close());

async function open(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  await page.route('**', (route) => {
    const url = route.request().url();
    if (url === `${ORIGIN}/`) {
      return route.fulfill({ contentType: 'text/html', body: `<!DOCTYPE html><body><script type="module" src="/${entry}"></script></body>` });
    }
    if (url === `${ORIGIN}/live`) return route.fulfill({ contentType: 'text/html', body: '<p>Fixture frame</p>' });
    if (files.has(url)) return route.fulfill({ contentType: 'text/javascript', body: files.get(url) });
    return route.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.waitForFunction(() => typeof window.poll === 'function' && document.querySelector('iframe'));
  // Start the poll first, then return a disconnect response while it's in flight.
  await page.evaluate(() => {
    window.poll();
    window.dispatchEvent(new MessageEvent('message', { origin: location.origin, data: 'browserbase-disconnected' }));
  });
  await page.waitForFunction(() => window.pending.has('remoteEnd') && window.pending.has('remotePoll'));
  return page;
}

for (const [end, late, expected] of [
  ['submitted', 'expired', 'Applied'],
  ['unrecorded', 'abandoned', 'Employer confirmed'],
  ['submitted', 'unrecorded', 'Employer confirmed']
]) {
  test(`Fill: ${end} then ${late} retains confirmation and shows the verified tracker result (#205)`, async (t) => {
    const page = await open(t);
    await page.evaluate((state) => window.pending.get('remoteEnd')(state), end);
    const heading = page.getByRole('heading', { name: 'Acme confirmed your application.' });
    await heading.waitFor();
    assert.equal((await page.locator('.status-pill').innerText()).trim(), end === 'submitted' ? 'Applied' : 'Employer confirmed');

    await page.evaluate(async (state) => {
      window.pending.get('remotePoll')(state);
      await window.lastPoll;
    }, late);
    assert.equal(await heading.isVisible(), true);
    assert.equal((await page.locator('.status-pill').innerText()).trim(), expected);
    if (expected === 'Employer confirmed') {
      assert.equal(await page.getByRole('status').getByRole('button', { name: 'Back to the role' }).isVisible(), true);
      assert.match(await page.getByRole('status').innerText(), /couldn’t verify this in Applied/);
      assert.doesNotMatch(await page.getByRole('status').innerText(), /I applied/);
    }
  });
}
