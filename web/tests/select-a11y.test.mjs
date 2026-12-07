// Settings dropdown (#176): keyboard, focus, Escape and Tab, an empty list, and the hidden-input FormData contract,
// plus the name and active option Chromium's own accessibility tree exposes. Select.svelte is bundled in memory and
// mounted inside a <label class="field"> shaped like the Settings page: no app route, no Kit, no auth, no .env, no
// listening server, and every request other than the two fixture files is aborted.
// This checks what the browser exposes to assistive technology, not what any screen reader announces.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { chromium } from 'playwright-core';
import { build, normalizePath } from 'vite';

const WEB = fileURLToPath(new URL('..', import.meta.url));
const SELECT = normalizePath(fileURLToPath(new URL('../src/lib/components/Select.svelte', import.meta.url)));
const GRADUATION = normalizePath(fileURLToPath(new URL('../src/lib/graduation.ts', import.meta.url)));
const ORIGIN = 'http://select-fixture.test';
const ENTRY = 'virtual:select-fixture';

// Same shape as the Settings degree field: [{ '', 'Not set' }, ...DEGREES]. Its value is a getter/setter pair over
// reactive state, which is what bind:value compiles to (the EEO fields), so window.setDegree is a code-driven change.
// window.changes records each onvaluechange call, with what the form and the button show at that moment (#180).
const ENTRY_CODE = `
import { mount } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import Select from ${JSON.stringify(SELECT)};
import { gradYearBounds } from ${JSON.stringify(GRADUATION)};
window.gradYearBounds = gradYearBounds;
const degrees = [
  { value: '', label: 'Not set' },
  { value: 'bachelors', label: 'Bachelor’s' },
  { value: 'masters', label: 'Master’s' },
  { value: 'phd', label: 'PhD' }
];
const bound = new SvelteMap([['degree', '']]);
window.setDegree = (v) => bound.set('degree', v);
mount(Select, {
  target: document.getElementById('field-degree'),
  props: {
    name: 'degree',
    labelledby: 'lbl-degree',
    options: degrees,
    get value() { return bound.get('degree'); },
    set value(v) { bound.set('degree', v); },
    onvaluechange: (value) => {
      const button = document.querySelector('#field-degree [role=combobox]');
      window.changes.push({
        value,
        form: new FormData(document.getElementById('form')).get('degree'),
        bound: bound.get('degree'),
        shown: button.textContent.trim(),
        expanded: button.getAttribute('aria-expanded')
      });
    }
  }
});
mount(Select, { target: document.getElementById('field-empty'), props: { name: 'empty', labelledby: 'lbl-empty', options: [] } });
window.addEventListener('keydown', (e) => { window.lastKey = { key: e.key, prevented: e.defaultPrevented }; });
window.changes = [];
`;

const changes = (page) => page.evaluate(() => window.changes);
const heard = (value, shown) => ({ value, form: value, bound: value, shown, expanded: 'false' });

const html = (entry) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Select fixture</title></head>
<body>
  <form id="form">
    <label class="field" id="field-degree"><span id="lbl-degree">Degree</span>
    </label>
    <label class="field" id="field-empty"><span id="lbl-empty">Nothing to choose</span>
    </label>
    <input id="after" name="after" aria-label="Next field" />
  </form>
  <script type="module" src="/${entry}"></script>
</body></html>`;

const DEGREE = '#field-degree [role=combobox]';
const EMPTY = '#field-empty [role=combobox]';

async function bundleFixture() {
  const out = await build({
    configFile: false,
    root: WEB,
    envDir: false, // read no .env file
    publicDir: false,
    logLevel: 'error',
    css: { postcss: {} }, // an inline config stops Vite loading the app's Tailwind setup
    plugins: [
      svelte({ configFile: false, compilerOptions: { css: 'injected' } }),
      {
        name: 'select-fixture-entry',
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
  await page.waitForSelector(DEGREE);
  await page.waitForSelector(EMPTY);
  return { page, errors };
}

// DOM state of one dropdown and the form it submits with. Svelte flushes in a microtask after each key, so a later
// evaluate (a new task) already sees the update.
const state = (page, sel) =>
  page.evaluate((s) => {
    const b = document.querySelector(s);
    const ad = b.getAttribute('aria-activedescendant');
    const opt = ad ? document.getElementById(ad) : null;
    const controls = b.getAttribute('aria-controls');
    return {
      expanded: b.getAttribute('aria-expanded'),
      controls,
      controlsTarget: controls ? (document.getElementById(controls)?.getAttribute('role') ?? 'missing') : null,
      activedescendant: ad,
      activeRole: opt ? opt.getAttribute('role') : ad ? 'missing' : null,
      activeText: opt?.textContent.trim() ?? null,
      activeSelected: opt?.getAttribute('aria-selected') ?? null,
      listbox: !!b.parentElement.querySelector('[role=listbox]'),
      focused: document.activeElement === b,
      shown: b.textContent.trim(),
      form: Object.fromEntries(new FormData(document.getElementById('form')))
    };
  }, sel);

// What Chromium itself exposes for the combobox, read over CDP from its accessibility tree.
async function axOf(page, sel) {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { result } = await cdp.send('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(sel)})` });
    const { nodes } = await cdp.send('Accessibility.getPartialAXTree', { objectId: result.objectId, fetchRelatives: false });
    const node = nodes[0];
    const props = Object.fromEntries((node.properties ?? []).map((p) => [p.name, p.value]));
    let activeOption = null;
    const rel = props.activedescendant?.relatedNodes?.[0];
    if (rel) {
      const { object } = await cdp.send('DOM.resolveNode', { backendNodeId: rel.backendDOMNodeId });
      const { result: id } = await cdp.send('Runtime.callFunctionOn', {
        objectId: object.objectId,
        functionDeclaration: 'function () { return this.id; }',
        returnByValue: true
      });
      activeOption = id.value;
    }
    return { role: node.role?.value, name: node.name?.value, ignored: node.ignored, expanded: props.expanded?.value, activeOption, raw: node.properties };
  } finally {
    await cdp.detach();
  }
}

function assertClosed(s, why) {
  assert.equal(s.expanded, 'false', why);
  assert.equal(s.listbox, false, why);
  assert.equal(s.controls, null, `${why}: no aria-controls pointing at a list that is not rendered`);
  assert.equal(s.activedescendant, null, `${why}: no active option while closed`);
}

function assertActive(s, i, text, why) {
  assert.equal(s.expanded, 'true', why);
  assert.equal(s.controls, 'dd-degree', why);
  assert.equal(s.controlsTarget, 'listbox', `${why}: aria-controls names the rendered listbox`);
  assert.equal(s.activedescendant, `dd-degree-opt-${i}`, why);
  assert.equal(s.activeRole, 'option', `${why}: aria-activedescendant names a rendered option`);
  assert.equal(s.activeText, text, why);
  assert.equal(s.focused, true, `${why}: focus stays on the combobox`);
}

test('the combobox is named exactly by its visible Settings label, in the DOM and in Chromium', async (t) => {
  const { page, errors } = await open(t);
  assert.equal(await page.getByRole('combobox', { name: 'Degree', exact: true }).count(), 1);
  assert.equal(await page.getByRole('combobox', { name: 'Nothing to choose', exact: true }).count(), 1);
  assertClosed(await state(page, DEGREE), 'initially');

  const ax = await axOf(page, DEGREE);
  assert.equal(ax.ignored, false);
  assert.equal(ax.name, 'Degree', `Chromium name; properties: ${JSON.stringify(ax.raw)}`);
  assert.match(String(ax.role), /combo/i, `Chromium role: ${ax.role}`);
  assert.notEqual(ax.expanded, true);
  assert.equal(ax.activeOption, null);
  assert.deepEqual(errors, []);
});

test('keyboard: Tab in, arrows move the active option, Enter and Space choose, focus and FormData follow', async (t) => {
  const { page, errors } = await open(t);
  await page.keyboard.press('Tab');
  let s = await state(page, DEGREE);
  assert.equal(s.focused, true, 'Tab reaches the combobox');
  assertClosed(s, 'focused, not yet opened');
  assert.equal(s.form.degree, '');

  await page.keyboard.press('ArrowDown');
  assertActive(await state(page, DEGREE), 0, 'Not set', 'ArrowDown opens on the selected option');
  let ax = await axOf(page, DEGREE);
  assert.equal(ax.expanded, true, `Chromium expanded; properties: ${JSON.stringify(ax.raw)}`);
  assert.equal(ax.activeOption, 'dd-degree-opt-0', `Chromium active descendant; properties: ${JSON.stringify(ax.raw)}`);

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assertActive(await state(page, DEGREE), 2, 'Master’s', 'two more ArrowDowns');
  await page.keyboard.press('ArrowUp');
  assertActive(await state(page, DEGREE), 1, 'Bachelor’s', 'ArrowUp');
  ax = await axOf(page, DEGREE);
  assert.equal(ax.activeOption, 'dd-degree-opt-1', 'Chromium follows the active option');

  await page.keyboard.press('Enter');
  s = await state(page, DEGREE);
  assertClosed(s, 'after Enter');
  assert.equal(s.focused, true, 'focus stays on the combobox after choosing');
  assert.equal(s.shown, 'Bachelor’s');
  assert.equal(s.form.degree, 'bachelors', 'the hidden input submits the chosen value');
  assert.deepEqual(await changes(page), [heard('bachelors', 'Bachelor’s')], 'one onvaluechange call, after the choice is committed');

  await page.keyboard.press('Enter');
  s = await state(page, DEGREE);
  assertActive(s, 1, 'Bachelor’s', 'reopening starts on the chosen option');
  assert.equal(s.activeSelected, 'true');

  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowUp');
  assertActive(await state(page, DEGREE), 3, 'PhD', 'ArrowUp wraps to the last option');
  await page.keyboard.press('Space');
  s = await state(page, DEGREE);
  assertClosed(s, 'after Space');
  assert.equal(s.focused, true);
  assert.equal(s.form.degree, 'phd');
  assert.deepEqual(await changes(page), [heard('bachelors', 'Bachelor’s'), heard('phd', 'PhD')]);
  assert.deepEqual(errors, []);
});

test('Escape closes without changing the value, and only claims the key while open', async (t) => {
  const { page, errors } = await open(t);
  await page.focus(DEGREE);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert.equal((await state(page, DEGREE)).form.degree, 'bachelors');

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assertActive(await state(page, DEGREE), 2, 'Master’s', 'moved off the chosen option');
  await page.keyboard.press('Escape');
  const s = await state(page, DEGREE);
  assertClosed(s, 'after Escape');
  assert.equal(s.focused, true, 'focus stays on the combobox');
  assert.equal(s.shown, 'Bachelor’s');
  assert.equal(s.form.degree, 'bachelors', 'Escape keeps the earlier choice');
  assert.deepEqual(await changes(page), [heard('bachelors', 'Bachelor’s')], 'Escape does not call onvaluechange');
  assert.deepEqual(await page.evaluate(() => window.lastKey), { key: 'Escape', prevented: true });

  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => window.lastKey), { key: 'Escape', prevented: false }, 'a closed dropdown leaves Escape to the page');
  assert.deepEqual(errors, []);
});

test('Tab while open closes the list, keeps the value and moves focus on', async (t) => {
  const { page, errors } = await open(t);
  await page.focus(DEGREE);
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  assertActive(await state(page, DEGREE), 1, 'Bachelor’s', 'open with a different active option');
  await page.keyboard.press('Tab');
  const s = await state(page, DEGREE);
  assertClosed(s, 'after Tab');
  assert.equal(s.focused, false);
  assert.equal(s.form.degree, '', 'Tab does not choose the active option');
  assert.equal(await page.evaluate((sel) => document.activeElement === document.querySelector(sel), EMPTY), true, 'focus moved to the next field');
  assert.deepEqual(await changes(page), [], 'Tab does not call onvaluechange');
  assert.deepEqual(errors, []);
});

test('an empty option list never opens, throws nothing and submits an empty value', async (t) => {
  const { page, errors } = await open(t);
  await page.focus(EMPTY);
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Space', 'Escape']) {
    await page.keyboard.press(key);
    const s = await state(page, EMPTY);
    assert.equal(s.expanded, 'false', key);
    assert.equal(s.controls, null, key);
    assert.equal(s.activedescendant, null, key);
    assert.equal(s.focused, true, key);
  }
  await page.click(EMPTY);
  const s = await state(page, EMPTY);
  assert.equal(s.expanded, 'false', 'click');
  assert.equal(s.form.empty, '');
  assert.deepEqual(await changes(page), []);
  assert.deepEqual(errors, []);
});

// Verified in Chromium before the fix: the option's click reached the wrapping <label>, whose activation clicked the
// combobox again and reopened the list right after the pick.
test('a mouse pick inside the field label chooses, closes and keeps focus on the combobox', async (t) => {
  const { page, errors } = await open(t);
  await page.click(DEGREE);
  let s = await state(page, DEGREE);
  assert.equal(s.expanded, 'true', 'clicking the combobox opens it');
  assert.equal(s.focused, true);

  await page.getByRole('option', { name: 'PhD', exact: true }).click();
  s = await state(page, DEGREE);
  assertClosed(s, 'after a mouse pick');
  assert.equal(s.focused, true, 'focus stays on the combobox after a mouse pick');
  assert.equal(s.shown, 'PhD');
  assert.equal(s.form.degree, 'phd', 'the hidden input submits the picked value');
  assert.deepEqual(await changes(page), [heard('phd', 'PhD')], 'one onvaluechange call for a mouse choice');
  assert.deepEqual(errors, []);
});

test('clicking the visible label text still focuses and opens the combobox', async (t) => {
  const { page, errors } = await open(t);
  await page.click('#lbl-degree');
  const s = await state(page, DEGREE);
  assert.equal(s.focused, true, 'the label focuses its combobox');
  assert.equal(s.expanded, 'true', 'the label activates its combobox');
  assert.equal(s.form.degree, '');
  assert.deepEqual(await changes(page), []);
  assert.deepEqual(errors, []);
});

test('no onvaluechange on mount, on a code-driven value change, or when re-choosing the current option (#180)', async (t) => {
  const { page, errors } = await open(t);
  assert.deepEqual(await changes(page), [], 'mount');

  await page.evaluate(() => window.setDegree('masters'));
  let s = await state(page, DEGREE);
  assert.equal(s.form.degree, 'masters');
  assert.equal(s.shown, 'Master’s');
  assert.deepEqual(await changes(page), [], 'code-driven change');

  await page.focus(DEGREE);
  await page.keyboard.press('Enter');
  assertActive(await state(page, DEGREE), 2, 'Master’s', 'opens on the current option');
  await page.keyboard.press('Enter');
  s = await state(page, DEGREE);
  assertClosed(s, 'keyboard re-choice still closes');
  assert.equal(s.focused, true);

  await page.click(DEGREE);
  await page.getByRole('option', { name: 'Master’s', exact: true }).click();
  s = await state(page, DEGREE);
  assertClosed(s, 'mouse re-choice still closes');
  assert.equal(s.focused, true);
  assert.equal(s.form.degree, 'masters');
  assert.deepEqual(await changes(page), [], 're-choosing the current option');
  assert.deepEqual(errors, []);
});

// Source wiring only: every Settings dropdown hands its changes to the same markDirty the panel's native oninput uses.
// This reads the page and its Details fields (#196); it does not mount the Settings page or exercise its prompt.
test('Settings wires all four dropdowns to the markDirty its panel oninput uses', async () => {
  const page = await readFile(new URL('../src/routes/(app)/settings/+page.svelte', import.meta.url), 'utf8');
  const details = await readFile(new URL('../src/routes/(app)/settings/DetailsFields.svelte', import.meta.url), 'utf8');
  assert.match(page, /const markDirty = \(\) => \(dirty = true\);/, 'markDirty sets the unsaved-changes flag');
  assert.match(page, /<div class="panel" role="tabpanel".*oninput=\{markDirty\}/, 'the panel oninput uses markDirty');
  assert.match(page, /<DetailsFields\b[^\n]*\s\{markDirty\}/, 'the Details fields get the same markDirty');
  assert.match(details, /markDirty: \(\) => void/, 'DetailsFields takes markDirty as a prop');
  const src = page + details;
  const selects = [...src.matchAll(/<Select\b[^\n]*/g)].map((m) => m[0]);
  assert.equal(selects.length, 4, 'work authorization, sponsorship, degree and the EEO loop');
  for (const name of ['name="workAuth"', 'name="requiresSponsorship"', 'name="degree"', 'name={key}']) {
    const tag = selects.find((s) => s.includes(name));
    assert.ok(tag, `a Settings dropdown with ${name}`);
    assert.match(tag, /\sonvaluechange=\{markDirty\}\s/, `${name} passes onvaluechange={markDirty}`);
  }
});

// #184: the browser's own range check, with limits from the real gradYearBounds at a fixed date. It proves the
// browser blocks submitting before any action is posted; that Settings renders these limits is the source check below.
test('an over-limit graduation year never submits; the limit and a blank year do', async (t) => {
  const { page, errors } = await open(t);
  const bounds = await page.evaluate(() => {
    const { min, max } = window.gradYearBounds(new Date('2026-12-31T23:59:59.999Z'));
    const form = document.createElement('form');
    form.innerHTML = `<input id="grad" name="graduationYear" type="number" min="${min}" max="${max}" aria-label="Graduation year"><button id="grad-save">Save</button>`;
    window.submits = [];
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      window.submits.push(new FormData(form).get('graduationYear'));
    });
    document.body.append(form);
    return { min, max };
  });
  assert.deepEqual(bounds, { min: 1950, max: 2036 });

  await page.fill('#grad', '2037');
  await page.click('#grad-save');
  assert.deepEqual(await page.evaluate(() => window.submits), [], 'max + 1 is stopped before submit');
  assert.equal(await page.evaluate(() => document.getElementById('grad').validity.rangeOverflow), true);

  await page.fill('#grad', '2036');
  await page.click('#grad-save');
  await page.fill('#grad', '');
  await page.click('#grad-save');
  assert.deepEqual(await page.evaluate(() => window.submits), ['2036', ''], 'the limit and a blank year submit');
  assert.deepEqual(errors, []);
});

// Source wiring only (#184): Settings takes the year limits from its server load and the action checks the same
// helper. The behaviour of both is covered in settings-actions.test.mjs.
test('Settings year input and saveEducation both use the shared graduation year limits', async () => {
  const page = await readFile(new URL('../src/routes/(app)/settings/+page.svelte', import.meta.url), 'utf8');
  const details = await readFile(new URL('../src/routes/(app)/settings/DetailsFields.svelte', import.meta.url), 'utf8');
  const server = await readFile(new URL('../src/routes/(app)/settings/+page.server.ts', import.meta.url), 'utf8');
  assert.match(page, /<DetailsFields\b[^\n]*\sgradYear=\{data\.gradYear\}/, 'the page hands its load limits to the Details fields');
  assert.match(details, /name="graduationYear" type="number" min=\{gradYear\.min\} max=\{gradYear\.max\}/);
  assert.doesNotMatch(page + details, /max="2100"/);
  assert.match(server, /gradYear: gradYearBounds\(\)/, 'the load adds the limits to every return');
  assert.match(server, /const \{ min: minYear, max: maxYear \} = gradYearBounds\(\);/, 'saveEducation checks the same limits');
  assert.doesNotMatch(server, /getUTCFullYear\(\)/, 'no second copy of the year arithmetic');
});
