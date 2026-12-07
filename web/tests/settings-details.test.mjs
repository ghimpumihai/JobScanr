// Settings "Your details" fields (#196): edits in progress survive a refreshed profile prop, and opening the section
// again shows the newest saved profile. DetailsFields.svelte is bundled in memory with the same harness as
// select-a11y.test.mjs: no app route, no Kit, no auth, no .env, no listening server, and every request other than the
// fixture files is aborted. The profiles are synthetic. window.remount does what the page's {#key section} does when
// Details is closed and opened again; window.setProfile is what invalidateAll does to the page data.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const LIB = normalizePath(fileURLToPath(new URL('../src/lib', import.meta.url)));
const DETAILS = normalizePath(fileURLToPath(new URL('../src/routes/(app)/settings/DetailsFields.svelte', import.meta.url)));
const ORIGIN = 'http://details-fixture.test';
const ENTRY = 'virtual:details-fixture';

// What the load returns before a save, and after one that cleared work authorization (#196) and changed other fields.
const SAVED = {
  id: 1,
  email: 'jane@example.com',
  full_name: 'Jane Doe',
  phone: '+44 20 0000 0000',
  location: 'London',
  linkedin: 'https://l.example/jane',
  years_experience: 2,
  notice_period_days: 30,
  work_authorization: 'yes',
  requires_sponsorship: 'no',
  education: { school: 'UCL', degree: 'bachelors', field_of_study: 'Computer Science', graduation_year: 2024 }
};
const FRESH = {
  ...SAVED,
  full_name: 'Jane Q Doe',
  phone: undefined,
  github: 'https://g.example/jane',
  years_experience: 3,
  work_authorization: '',
  requires_sponsorship: 'yes',
  education: { school: 'UCL', degree: 'masters' }
};
// The FormData each profile renders as.
const SAVED_FORM = {
  fullName: 'Jane Doe',
  phone: '+44 20 0000 0000',
  location: 'London',
  linkedin: 'https://l.example/jane',
  github: '',
  portfolio: '',
  yearsExperience: '2',
  noticePeriodDays: '30',
  workAuth: 'yes',
  requiresSponsorship: 'no',
  school: 'UCL',
  degree: 'bachelors',
  fieldOfStudy: 'Computer Science',
  graduationYear: '2024'
};
const FRESH_FORM = {
  ...SAVED_FORM,
  fullName: 'Jane Q Doe',
  phone: '',
  github: 'https://g.example/jane',
  yearsExperience: '3',
  workAuth: '',
  requiresSponsorship: 'yes',
  degree: 'masters',
  fieldOfStudy: '',
  graduationYear: ''
};

const ENTRY_CODE = `
import { flushSync, mount, unmount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import DetailsFields from ${JSON.stringify(DETAILS)};
const props = new SvelteMap([['profile', ${JSON.stringify(SAVED)}]]);
let app;
window.dirty = 0;
window.setProfile = (profile) => {
  props.set('profile', profile);
  flushSync();
};
window.remount = () => {
  if (app) unmount(app);
  app = mount(DetailsFields, {
    target: document.getElementById('form'),
    props: {
      get profile() { return props.get('profile'); },
      gradYear: { min: 1950, max: 2036 },
      markDirty: () => window.dirty++
    }
  });
  flushSync();
};
window.remount();
`;

const html = (entry) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Details fixture</title></head>
<body>
  <form id="form"></form>
  <script type="module" src="/${entry}"></script>
</body></html>`;

const combobox = (name) => `#form [role=combobox][aria-labelledby="lbl-${name}"]`;

async function bundleFixture() {
  const out = await build({
    configFile: false,
    root: WEB,
    envDir: false, // read no .env file
    publicDir: false,
    logLevel: 'error',
    css: { postcss: {} }, // an inline config stops Vite loading the app's Tailwind setup
    resolve: { alias: { $lib: LIB } },
    plugins: [
      svelte({ configFile: false, compilerOptions: { css: 'injected' } }),
      {
        name: 'details-fixture-entry',
        resolveId: (id) => (id === ENTRY ? `\0${ENTRY}` : null),
        load: (id) => (id === `\0${ENTRY}` ? ENTRY_CODE : null)
      }
    ],
    build: {
      write: false,
      emptyOutDir: false,
      copyPublicDir: false,
      minify: false,
      sourcemap: false,
      modulePreload: false,
      reportCompressedSize: false,
      rolldownOptions: { input: ENTRY }
    }
  });
  const chunks = (Array.isArray(out) ? out : [out]).flatMap((o) => o.output).filter((c) => c.type === 'chunk');
  const entry = chunks.find((c) => c.isEntry);
  assert.ok(entry, 'the fixture bundle has an entry chunk');
  return { entry: entry.fileName, files: new Map(chunks.map((c) => [`${ORIGIN}/${c.fileName}`, c.code])) };
}

let browser;
let bundle;
before(async () => {
  bundle = await bundleFixture();
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
});

async function open(t) {
  const page = await browser.newPage();
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.route('**', (route) => {
    const url = route.request().url();
    if (url === `${ORIGIN}/`) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html(bundle.entry) });
    const code = bundle.files.get(url);
    if (code !== undefined) return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: code });
    return route.abort();
  });
  await page.goto(`${ORIGIN}/`);
  await page.waitForSelector(combobox('degree'));
  return { page, errors };
}

const form = (page) => page.evaluate(() => Object.fromEntries(new FormData(document.getElementById('form'))));
const shown = (page, name) => page.$eval(combobox(name), (b) => b.textContent.trim());

async function choose(page, name, label) {
  await page.click(combobox(name));
  await page.getByRole('option', { name: label, exact: true }).click();
}

test('edits in progress survive a refreshed profile prop (#196)', async (t) => {
  const { page, errors } = await open(t);
  assert.deepEqual(await form(page), SAVED_FORM, 'mounted from the saved profile');

  await page.fill('#form input[name=fullName]', 'Janet Doe');
  await choose(page, 'workAuth', 'Not set');
  assert.equal(await page.evaluate(() => window.dirty), 1, 'the dropdown change reaches markDirty');

  await page.evaluate((p) => window.setProfile(p), FRESH);
  assert.deepEqual(await form(page), { ...SAVED_FORM, fullName: 'Janet Doe', workAuth: '' }, 'neither edits nor untouched fields change');
  assert.equal(await shown(page, 'workAuth'), 'Not set');
  assert.equal(await shown(page, 'degree'), 'Bachelor’s');
  assert.equal(await page.evaluate(() => window.dirty), 1, 'a new prop is not a user change');
  assert.deepEqual(errors, []);
});

test('opening the section again shows the newest saved profile, Not set included (#196)', async (t) => {
  const { page, errors } = await open(t);
  await page.fill('#form input[name=fullName]', 'Janet Doe');
  await page.evaluate((p) => window.setProfile(p), FRESH);
  await page.evaluate(() => window.remount());

  assert.deepEqual(await form(page), FRESH_FORM);
  assert.equal(await shown(page, 'workAuth'), 'Not set');
  assert.equal(await shown(page, 'requiresSponsorship'), 'Yes');
  assert.equal(await shown(page, 'degree'), 'Master’s');
  assert.equal(await page.$eval('#form input[readonly]', (i) => i.value), 'jane@example.com');
  assert.equal(await page.evaluate(() => window.dirty), 0, 'mounting is not a user change');
  assert.deepEqual(errors, []);
});
