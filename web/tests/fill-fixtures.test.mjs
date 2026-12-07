// Fill engine against local forms in a real headless Chromium, with every network request blocked (#129).
// Synthetic forms shaped like each ATS for now; Task 3.4 adds saved copies of real apply pages to fixtures/apply/.
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { after, before, describe, it, test } from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
const { applyMemory, fillPage, eeoChoice, educationChoice, locationChoice, normalizeQuestion, typeAnswer, optionChoice, readFields, writeField, searchField, LeftFormError } = await vite.ssrLoadModule('/src/lib/server/remoteApply/fill.ts');
const { captchaVisible, isConfirmation } = await vite.ssrLoadModule('/src/lib/server/remoteApply/detect.ts');

let browser;
before(async () => {
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await vite.close();
});

const PROFILE = {
  full_name: 'Jane Q Doe',
  email: 'jane@example.com',
  phone: '+44 7000 000000',
  location: 'London, UK',
  linkedin: 'https://linkedin.com/in/jane',
  github: 'https://github.com/jane'
};
const CV = { name: 'Jane Doe CV.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4 test') };

// Any submit attempt (button click, Enter, form.submit) flips window.__submitted.
const TRAP = `<script>
  window.__submitted = false;
  document.addEventListener('submit', (e) => { e.preventDefault(); window.__submitted = true; }, true);
  document.addEventListener('click', (e) => { if (e.target.closest('button,[type=submit]')) window.__submitted = true; }, true);
</script>`;

// #186: tests declared with parallelTest run two at a time, in one suite after the serial tests. Only tests that meet
// all of these join: every page comes from open() (its own browser context, every request aborted); the page has no
// timers, delayed routes or navigation and the test asserts no elapsed time; shared constants are only read. Their
// pages are closed by t.after, so a failed assertion cannot leave a page running beside the next test.
const PARALLEL = [];
const parallelTest = (name, fn) => PARALLEL.push([name, fn]);
const parallelScope = new AsyncLocalStorage(); // the running parallel test's context, for open()

async function open(html) {
  const page = await browser.newPage();
  parallelScope.getStore()?.after(() => (page.isClosed() ? undefined : page.close().catch(() => {})));
  await page.route('**', (route) => route.abort()); // nothing may leave the machine
  await page.setContent(html + TRAP);
  return page;
}

const GREENHOUSE = `<form>
  <label for="first_name">First Name</label><input id="first_name" name="first_name">
  <label for="last_name">Last Name</label><input id="last_name" name="last_name">
  <label for="email">Email</label><input id="email" name="email" type="email">
  <label for="phone">Phone</label><input id="phone" name="phone" type="tel">
  <label for="resume">Resume/CV</label><input id="resume" type="file">
  <label for="question_1">Are you legally authorized to work?</label>
  <select id="question_1" name="question_1"><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
  <label for="question_2">Will you require visa sponsorship?</label><input id="question_2" name="question_2">
  <label for="question_3">LinkedIn Profile</label><input id="question_3" name="question_3">
  <label for="question_4">Why Acme?</label><textarea id="question_4" name="question_4"></textarea>
  <button type="submit">Submit application</button>
</form>`;

const GH_PLAN = {
  version: 1,
  platform: 'greenhouse',
  posting_url: 'https://job-boards.greenhouse.io/acme/jobs/1',
  fields: [
    { name: 'question_1', label: 'Are you legally authorized to work?', type: 'single_select', value: 1, option_label: 'Yes' },
    { name: 'question_2', label: 'Will you require visa sponsorship?', type: 'short_text', value: 'No' },
    { name: 'question_3', label: 'LinkedIn Profile', type: 'short_text', value: 'https://linkedin.com/in/jane' },
    { name: 'question_9', label: 'Removed since the plan was built', type: 'short_text', value: 'x' }
  ],
  for_user: [{ name: 'question_4', label: 'Why Acme?', reason: 'open_ended' }]
};

parallelTest('Greenhouse-shaped form: planned answers by name, standard fields by label, CV attached, nothing submitted; Settings right-to-work defaults are not typed', async () => {
  const page = await open(GREENHOUSE);
  const result = await fillPage(page, GH_PLAN, PROFILE, CV);
  const value = (sel) => page.inputValue(sel);

  assert.equal(await value('#first_name'), 'Jane');
  assert.equal(await value('#last_name'), 'Q Doe');
  assert.equal(await value('#email'), 'jane@example.com');
  assert.equal(await value('#phone'), '+44 7000 000000');
  // An old plan's Settings answers to right-to-work questions: never typed, never offered (they depend on the country).
  assert.equal(await value('#question_1'), '');
  assert.equal(await value('#question_2'), '');
  assert.deepEqual(result.review, []);
  assert.equal(await value('#question_3'), 'https://linkedin.com/in/jane'); // planned, not claimed twice
  assert.equal(await value('#question_4'), ''); // open-ended: left for the user
  assert.deepEqual(await page.$eval('#resume', (el) => [...el.files].map((f) => f.name)), ['Jane Doe CV.pdf']);
  assert.equal(result.cvAttached, true);
  assert.deepEqual(result.unfilled, ['Removed since the plan was built']); // a missing field is reported, not guessed
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('LLM drafts go only into their own free-text field and are never submitted (#59)', async () => {
  const page = await open(`<form>
    <label for="question_4">Why Acme?</label><textarea id="question_4" name="question_4"></textarea>
    <label for="question_5">Tell us about a project</label><input id="question_5" name="question_5">
    <label for="question_6">Pick one</label><select id="question_6" name="question_6"><option value="">--</option><option>I build payments.</option></select>
    <label for="question_7">Notes</label><textarea id="question_7" name="question_7"></textarea>
    <label for="cover">Anything else?</label><textarea id="cover" name="cover"></textarea>
    <button type="submit">Submit</button>
  </form>`);
  const draft = (name, label, extra = {}) => ({ name, label, reason: 'open_ended', type: 'long_text', draft: `Draft for ${label}.`, draft_status: 'generated', ...extra });
  const plan = {
    ...GH_PLAN,
    fields: [],
    for_user: [
      draft('question_4', 'Why Acme?'),
      draft('question_5', 'Tell us about a project'),
      draft('question_6', 'Pick one'), // not free text: never typed
      draft('question_7', 'Notes', { draft: undefined, draft_status: 'unanswered', draft_reason: 'rate_limit_exceeded' }),
      draft('question_99', 'Removed from the form')
    ]
  };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.inputValue('#question_4'), 'Draft for Why Acme?.');
  assert.equal(await page.inputValue('#question_5'), 'Draft for Tell us about a project.');
  assert.equal(await page.inputValue('#question_6'), '');
  assert.equal(await page.inputValue('#question_7'), '');
  assert.equal(await page.inputValue('#cover'), '');
  assert.deepEqual(result.drafted, ['Why Acme?', 'Tell us about a project']);
  assert.deepEqual(result.unfilled, ['Pick one', 'Removed from the form']);
  assert.equal(result.planned, 4);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('saved answers go only into their own field; dropdowns only on an option match, any case; salary only offered (answer memory)', async () => {
  const page = await open(`<form>
    <label for="question_7">Salary expectations</label><input id="question_7" name="question_7">
    <label for="question_8">Willing to relocate?</label><select id="question_8" name="question_8"><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
    <label for="question_9">Work arrangement</label><select id="question_9" name="question_9"><option value="">--</option><option>Remote</option><option>Hybrid</option></select>
    <label for="question_10">I consent</label><input id="question_10" name="question_10" type="checkbox">
    <label for="question_11">Years of experience</label><select id="question_11" name="question_11"><option value="">--</option><option value="1">0-1</option><option value="2">1-3</option><option value="3">3-5</option></select>
    <label for="other">Anything else?</label><textarea id="other" name="other"></textarea>
    <button type="submit">Submit</button>
  </form>`);
  const saved = (name, label, memory_answer, memory_match = 'exact') => ({ name, label, reason: 'no_confident_answer', memory_answer, memory_match });
  const plan = {
    ...GH_PLAN,
    fields: [],
    for_user: [
      saved('question_7', 'Salary expectations', '60,000 EUR', 'similar'),
      saved('question_8', 'Willing to relocate?', 'yes'),
      saved('question_9', 'Work arrangement', 'On site'), // not an option: left
      saved('question_10', 'I consent', 'yes'), // checkbox: never
      saved('question_11', 'Years of experience', '3'), // equals an option's value, not its label: left
      { name: 'other', label: 'Anything else?', reason: 'no_confident_answer' } // nothing saved
    ]
  };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.inputValue('#question_7'), ''); // salary: offered to check, never typed
  assert.equal(await page.inputValue('#question_8'), '1');
  assert.equal(await page.inputValue('#question_9'), '');
  assert.equal(await page.isChecked('#question_10'), false);
  assert.equal(await page.inputValue('#question_11'), '');
  assert.equal(await page.inputValue('#other'), '');
  assert.deepEqual(result.remembered, [{ label: 'Willing to relocate?', similar: false }]);
  assert.deepEqual(result.review, [{ key: 'name:question_7', value: '60,000 EUR' }]);
  assert.deepEqual(result.unfilled, ['Work arrangement', 'I consent', 'Years of experience']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('Lever-shaped form: single name field and URL fields, no plan', async () => {
  const page = await open(`<form>
    <label>Full name<input name="name"></label>
    <label>Email<input name="email" type="email"></label>
    <label>Phone<input name="phone"></label>
    <label>Current company<input name="org"></label>
    <label>LinkedIn URL<input name="urls[LinkedIn]"></label>
    <label>GitHub URL<input name="urls[GitHub]"></label>
    <label>Resume/CV<input type="file" name="resume" style="display:none"></label>
    <button type="submit">Submit application</button></form>`);
  const result = await fillPage(page, null, PROFILE, CV);

  assert.equal(await page.inputValue('[name=name]'), 'Jane Q Doe');
  assert.equal(await page.inputValue('[name=org]'), ''); // "company" never gets the person's name
  assert.equal(await page.inputValue('[name="urls[LinkedIn]"]'), 'https://linkedin.com/in/jane');
  assert.equal(await page.inputValue('[name="urls[GitHub]"]'), 'https://github.com/jane');
  assert.equal(result.cvAttached, true); // hidden file inputs still take the file
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('Ashby-shaped form: a combobox option is clicked, never a button', async () => {
  const page = await open(`<form>
    <label for="n">Name</label><input id="n" name="_systemfield_name">
    <label for="e">Email</label><input id="e" name="_systemfield_email">
    <label for="loc">Location</label><input id="loc" role="combobox" aria-controls="opts">
    <ul id="opts"><li role="option" onclick="document.getElementById('loc').dataset.picked = this.textContent">London, UK</li></ul>
    <label for="r">Resume</label><input id="r" type="file" name="_systemfield_resume">
    <button type="submit">Submit Application</button></form>`);
  await fillPage(page, null, PROFILE, CV);

  assert.equal(await page.inputValue('#n'), 'Jane Q Doe');
  assert.equal(await page.$eval('#loc', (el) => el.dataset.picked), 'London, UK');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('a server-rendered form is filled only once its scripts have loaded (#137)', async () => {
  // Like Greenhouse in a slow remote browser: the dropdown is in the page at once, but it opens only after the page's
  // script (here a fetch held back for 1.5 s) has run.
  const page = await browser.newPage();
  await page.route('**', async (route) => {
    if (!route.request().url().endsWith('/app.js')) return route.abort();
    await new Promise((r) => setTimeout(r, 1500));
    await route.fulfill({ contentType: 'text/javascript', body: '' });
  });
  await page.setContent(
    `<form><label for="q1">Willing to relocate</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
      <ul id="m1" hidden><li role="option" onclick="document.getElementById('q1').dataset.picked = this.textContent">Yes</li></ul></form>
    <script>
      fetch('https://form.test/app.js').then(() => {
        document.getElementById('q1').addEventListener('click', () => { document.getElementById('m1').hidden = false; });
      });
    </script>${TRAP}`,
    { waitUntil: 'domcontentloaded' }
  );
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Willing to relocate', type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.$eval('#q1', (el) => el.dataset.picked), 'Yes');
  assert.deepEqual(result.unfilled, []);
  await page.close();
});

test('a dropdown that takes more than 2 s to click is still filled (#137, Browserbase)', async () => {
  // A cover over the dropdown for 3 s stands in for a remote browser, where one click took ~2.5 s.
  const page = await open(`<form><label for="q1">Willing to relocate</label>
    <input id="q1" name="question_1" role="combobox" aria-controls="m1" onclick="document.getElementById('m1').hidden = false">
    <ul id="m1" hidden><li role="option" onclick="document.getElementById('q1').dataset.picked = this.textContent">Yes</li></ul>
    <div id="cover" style="position:fixed;inset:0"></div></form>
    <script>setTimeout(() => document.getElementById('cover').remove(), 3000);</script>`);
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Willing to relocate', type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.$eval('#q1', (el) => el.dataset.picked), 'Yes');
  assert.deepEqual(result.unfilled, []);
  await page.close();
});

// Labels from saved real forms that the first matcher got wrong (Task 3.4 audit, 2026-11-23).
parallelTest('real-form labels: one field for first and last name, ethnicity is not a city, a different legal name and a major stay empty', async () => {
  const page = await open(`<form>
    <label for="fl">First and Last Name</label><input id="fl" name="_systemfield_name">
    <label for="eth">Are you Hispanic/Latino?</label><input id="eth" name="hispanic_ethnicity" role="combobox">
    <label for="loc">Location (City)</label><input id="loc" name="candidate-location">
    <label for="legal">Legal Name (if different than above)</label><input id="legal" name="question_9">
    <label for="major">Please share the full name of your major/field of study</label><input id="major" name="question_10">
    <button type="submit">Submit</button></form>`);
  await fillPage(page, null, PROFILE, null);
  assert.equal(await page.inputValue('#fl'), 'Jane Q Doe');
  assert.equal(await page.inputValue('#eth'), '');
  assert.equal(await page.inputValue('#loc'), 'London, UK');
  assert.equal(await page.inputValue('#legal'), '');
  assert.equal(await page.inputValue('#major'), '');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Live trial 2026-11-25: Greenhouse dropdowns insert inputs while filling, which moved positional lookups onto the
// wrong fields (Phone got the city), and each unmatched dropdown waited Playwright's 30 s default.
test('inputs inserted mid-fill never shift values into the wrong fields', async () => {
  const page = await open(`<form>
    <label for="q1">Are you willing to relocate?</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
    <ul id="m1" hidden><li role="option">Yes</li><li role="option">No</li></ul>
    <label for="first">First Name</label><input id="first">
    <label for="phone">Phone</label><input id="phone" type="tel">
    <label for="loc">Location (City)</label><input id="loc" role="combobox">
    <button type="submit">Submit</button></form>
    <script>
      const q1 = document.getElementById('q1'), m1 = document.getElementById('m1');
      q1.addEventListener('click', () => {
        m1.hidden = false;
        // like react-select: a new input appears before the remaining fields
        q1.insertAdjacentHTML('afterend', '<input aria-hidden="true" style="width:1px">');
      });
      m1.addEventListener('click', (e) => { q1.value = e.target.textContent; m1.hidden = true; });
    </script>`);
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Are you willing to relocate?', type: 'single_select', value: 1, option_label: 'Yes' }] };
  const started = Date.now();
  const result = await fillPage(page, plan, PROFILE, null);

  assert.equal(await page.inputValue('#q1'), 'Yes'); // opened with a click, exact option picked
  assert.equal(await page.inputValue('#first'), 'Jane');
  assert.equal(await page.inputValue('#phone'), '+44 7000 000000'); // not the city
  assert.equal(await page.inputValue('#loc'), ''); // no exact option: cleared and left for the user
  assert.ok(result.unfilled.includes('Location (City)'));
  assert.ok(Date.now() - started < 15_000, `took ${Date.now() - started} ms`); // bounded waits, not 30 s each
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Live trial 2026-11-25: Lever read the uploaded CV and emptied "Full name" after it had been typed.
test('a page that clears fields after the CV upload, or a moment later, still ends up filled', async () => {
  const page = await open(`<form>
    <label for="r">Resume/CV</label><input id="r" type="file" name="resume">
    <label for="n">Full name</label><input id="n" name="name">
    <label for="e">Email</label><input id="e" type="email" name="email">
    <button type="submit">Submit</button></form>
    <script>
      const n = document.getElementById('n');
      document.getElementById('r').addEventListener('change', () => setTimeout(() => (n.value = ''), 200));
      let cleared = false; // and once more, shortly after the name was first typed
      n.addEventListener('input', () => { if (!cleared && n.value) { cleared = true; setTimeout(() => (n.value = ''), 300); } });
    </script>`);
  const result = await fillPage(page, null, PROFILE, CV);
  assert.equal(await page.inputValue('#n'), 'Jane Q Doe');
  assert.equal(await page.inputValue('#e'), 'jane@example.com');
  assert.equal(result.cvAttached, true);
  assert.deepEqual(result.unfilled, []);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a page with no recognisable fields fills nothing and reports the CV as unfilled', async () => {
  const page = await open('<form><input name="q1"><button type="submit">Go</button></form>');
  const result = await fillPage(page, null, PROFILE, CV);
  assert.equal(result.filled, 0);
  assert.deepEqual(result.unfilled, ['CV']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('captchaVisible is false on a page without challenge frames', async () => {
  const page = await open(GREENHOUSE);
  assert.equal(await captchaVisible(page), false);
  await page.close();
});

test('isConfirmation: a confirmation URL counts; confirmation text only once the form is gone', () => {
  assert.equal(isConfirmation('greenhouse', 'https://job-boards.greenhouse.io/acme/jobs/1/confirmation', '', true), true);
  assert.equal(isConfirmation('greenhouse', 'https://job-boards.greenhouse.io/acme/jobs/1', 'Apply for this job', true), false);
  assert.equal(isConfirmation('lever', 'https://jobs.lever.co/acme/abc/thanks', '', true), true);
  // A form or posting page can say "thanks for applying" itself.
  assert.equal(isConfirmation('ashby', 'https://jobs.ashbyhq.com/a/1/application', 'Thanks for applying', true), false);
  assert.equal(isConfirmation('ashby', 'https://jobs.ashbyhq.com/a/1/application', 'Thanks for applying', false), true);
  assert.equal(isConfirmation('workday', 'https://x/thanks', 'thanks for applying', false), false); // unsupported platform
});

// Review of PR #130: profile values must never go into an employer's own questions.
parallelTest('profile values stay out of textareas, custom questions, and long or question labels', async () => {
  const page = await open(`<form>
    <label for="e">Email</label><input id="e" type="email" name="email">
    <label for="w">Tell us about your website</label><textarea id="w" name="why"></textarea>
    <label for="q">Office location</label><input id="q" name="question_9">
    <label for="c">Phone</label><input id="c" name="cards[abc][field0]">
    <label for="o">Which office location would you prefer</label><input id="o" name="uuid-1">
    <label for="p">Phone?</label><input id="p" name="uuid-2">
    <label for="ph">Phone number</label><input id="ph" name="uuid-3">
    <input id="al" name="uuid-4" aria-label="Which office location would you prefer?">
    <input id="pl" name="uuid-5" placeholder="Your city if different from where you would like to work">
    <button type="submit">Submit</button></form>`);
  await fillPage(page, null, PROFILE, null);
  // A question carried only by aria-label or placeholder is judged the same way as one with a <label>.
  for (const id of ['#w', '#q', '#c', '#o', '#p', '#al', '#pl']) assert.equal(await page.inputValue(id), '', id);
  assert.equal(await page.inputValue('#ph'), '+44 7000 000000'); // short, not a question, UUID-named (Ashby)
  assert.equal(await page.inputValue('#e'), 'jane@example.com');
  await page.close();
});

parallelTest('a dropdown picks its own option even when a native select earlier on the page has the same text', async () => {
  const page = await open(`<form>
    <label for="eeo">Are you a veteran</label><select id="eeo"><option></option><option>Yes</option><option>No</option></select>
    <label for="q1">Willing to relocate</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
    <ul id="m1" hidden><li role="option">Yes</li><li role="option">No</li></ul>
    <button type="submit">Submit</button></form>
    <script>
      const q1 = document.getElementById('q1'), m1 = document.getElementById('m1');
      q1.addEventListener('click', () => (m1.hidden = false));
      m1.addEventListener('click', (e) => { q1.value = e.target.textContent; m1.hidden = true; });
    </script>`);
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Willing to relocate', type: 'single_select', value: 1, option_label: 'Yes' }] };
  const result = await fillPage(page, plan, PROFILE, null);
  assert.equal(await page.inputValue('#q1'), 'Yes');
  assert.equal(await page.inputValue('#eeo'), ''); // the native select is not touched
  assert.ok(!result.unfilled.includes('Willing to relocate'));
  await page.close();
});

parallelTest('fields re-rendered after the CV upload are found again and filled', async () => {
  const page = await open(`<form>
    <label for="r">Resume</label><input id="r" type="file" name="resume">
    <div id="box"><label for="n">Full name</label><input id="n" name="name"></div>
    <button type="submit">Submit</button></form>
    <script>
      document.getElementById('r').addEventListener('change', () => {
        document.getElementById('box').innerHTML = '<label for="n">Full name</label><input id="n" name="name">';
      });
    </script>`);
  const result = await fillPage(page, null, PROFILE, CV);
  assert.equal(await page.inputValue('#n'), 'Jane Q Doe');
  assert.deepEqual(result.unfilled, []);
  await page.close();
});

// Saved real apply pages (Task 3.4): every one must expose the standard fields and take the CV.
const FIXTURES = new URL('./fixtures/apply/', import.meta.url);
const REQUIRED_EMPTY = JSON.parse(readFileSync(new URL('required-empty.json', FIXTURES), 'utf8'));
for (const file of existsSync(FIXTURES) ? readdirSync(FIXTURES).filter((f) => f.endsWith('.html')) : []) {
  parallelTest(`saved page ${file}: standard fields and CV fill, nothing submitted`, async () => {
    const page = await open(readFileSync(new URL(file, FIXTURES), 'utf8'));
    const result = await fillPage(page, null, PROFILE, CV);
    assert.ok(result.filled >= 3, `only ${result.filled} field(s) filled: ${result.unfilled.join(', ')}`);
    assert.equal(result.cvAttached, true);
    // Required fields still empty, as listed before the answer panel's read-back replaced requiredEmpty.
    assert.deepEqual(result.required, REQUIRED_EMPTY[file]);
    assert.equal(await page.evaluate(() => window.__submitted), false);
    await page.close();
  });
}

parallelTest('saved Databricks form: required fields outside the question API are listed for the user, each once (#137)', async () => {
  const page = await open(readFileSync(new URL('greenhouse-6.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, PROFILE, CV);
  for (const label of ['Country', 'School', 'Degree', 'End date month', 'End date year', 'Are you legally authorized to work in the country in which you are applying?']) {
    assert.ok(result.required.includes(label), `${label} not listed: ${result.required.join(' | ')}`);
  }
  assert.ok(result.required.some((l) => l.startsWith('Please confirm whether any of the below applies to you.'))); // checkbox group, by legend
  for (const label of ['First Name', 'Last Name', 'Email', 'Phone']) assert.ok(!result.required.includes(label), `${label} was filled`);
  assert.equal(new Set(result.required).size, result.required.length);
  await page.close();
});

parallelTest('required-field check: chosen dropdowns, ticked groups and hidden inputs are not listed; empty ones are (#137)', async () => {
  const page = await open(`<form>
    <label for="a">Picked</label><input id="a" role="combobox" aria-required="true" aria-describedby="a-live">
    <label for="b">Not picked</label><input id="b" role="combobox" aria-required="true" aria-describedby="b-placeholder"><div id="b-placeholder">Select...</div>
    <input required aria-hidden="true" style="opacity:0">
    <label for="c">Hidden</label><input id="c" required style="display:none">
    <fieldset aria-required="true"><legend>Languages *</legend>
      <input type="checkbox" id="l1" name="langs[]" value="1"><label for="l1">English</label>
      <input type="checkbox" id="l2" name="langs[]" value="2"><label for="l2">French</label></fieldset>
    <fieldset aria-required="true"><legend>Ticked</legend><input type="checkbox" name="t[]" checked></fieldset>
    <label for="d">Optional</label><input id="d">
  </form>`);
  const result = await fillPage(page, null, {}, null);
  assert.deepEqual(result.required, ['Not picked', 'Languages']);
  await page.close();
});

parallelTest('a planned multi-select answer ticks its own box of the group and never unticks another (#137)', async () => {
  const group = (checked) => `<form><fieldset><legend>Select all that apply</legend>
    <input type="checkbox" id="o1" name="question_9[]" value="11" ${checked}><label for="o1">Citizen of Cuba</label>
    <input type="checkbox" id="o2" name="question_9[]" value="22"><label for="o2">None of the above</label></fieldset></form>`;
  const field = (value) => ({ ...GH_PLAN, fields: [{ name: 'question_9[]', label: 'Select all that apply', type: 'multi_select', value }], for_user: [] });
  let page = await open(group(''));
  let result = await fillPage(page, field(22), {}, null);
  assert.deepEqual([await page.isChecked('#o1'), await page.isChecked('#o2')], [false, true]);
  assert.equal(result.filled, 1);
  await page.close();

  page = await open(group('checked'));
  result = await fillPage(page, field(99), {}, null); // not an option on the live form
  assert.deepEqual([await page.isChecked('#o1'), await page.isChecked('#o2')], [true, false]);
  assert.deepEqual(result.unfilled, ['Select all that apply']);
  await page.close();
});

// Greenhouse's education typeaheads (#142): a list that loads after typing, like School, and fixed lists.
const TYPEAHEAD = `<script>
  // A react-select stand-in: clicking opens the list; typing replaces it 300 ms later with the matches from data-all.
  for (const input of document.querySelectorAll('[role=combobox]')) {
    const list = document.getElementById(input.getAttribute('aria-controls'));
    const show = (items) => (list.innerHTML = items.map((t) => '<div role="option">' + t + '</div>').join(''));
    const all = JSON.parse(input.dataset.all);
    input.addEventListener('click', () => show(input.dataset.search ? [] : all));
    // Any input, clearing too, reopens the menu; with no matches it shows "No options" over the fields below.
    input.addEventListener('input', () => setTimeout(() => {
      const found = all.filter((t) => t.toLowerCase().includes(input.value.toLowerCase()));
      if (found.length) show(found);
      else list.innerHTML = '<div style="height: 300px">No options</div>';
    }, 300));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') setTimeout(() => (list.innerHTML = ''), 350); });
    list.addEventListener('click', (e) => { input.dataset.picked = e.target.textContent; list.innerHTML = ''; input.value = ''; });
  }
</script>`;
const combo = (id, label, options, search = false) =>
  `<div style="position: relative"><label for="${id}">${label}</label><input id="${id}" role="combobox" aria-controls="${id}-list" ${search ? 'data-search="1"' : ''} data-all='${JSON.stringify(options).replaceAll("'", '&#39;')}'><div id="${id}-list" style="position: absolute; top: 100%; left: 0; width: 600px; background: #fff; z-index: 5"></div></div>`;

test('education typeaheads pick the best option or stay empty, never "Other" (#142)', async () => {
  const page = await open(`<form>
    ${combo('school--0', 'School', ['University College London', 'University of London', 'Other'], true)}
    ${combo('degree--0', 'Degree', ["Associate's Degree", "Bachelor's Degree", "Master's Degree", 'Other'])}
    ${combo('discipline--0', 'Discipline', ['Computer Engineering', 'Mathematics', 'Other'])}
    <label for="end-year--0">End date year</label><input id="end-year--0" type="number">
    <label for="q">Where did you study?</label><textarea id="q" name="question_5"></textarea>
    <button type="submit">Submit</button></form>${TYPEAHEAD}`);
  const profile = { education: { school: 'University College London', degree: 'masters', field_of_study: 'Computer Science', graduation_year: '2024' } };
  const result = await fillPage(page, null, profile, null);
  const picked = (id) => page.$eval(`[id="${id}"]`, (el) => el.dataset.picked ?? '');
  assert.equal(await picked('school--0'), 'University College London'); // typed, then the list that loaded
  assert.equal(await picked('degree--0'), "Master's Degree"); // the stored value is "masters", shown as Master’s
  assert.equal(await picked('discipline--0'), ''); // no Computer Science: left empty, not "Other"
  assert.equal(await page.inputValue('[id="discipline--0"]'), '');
  assert.equal(await page.inputValue('[id="end-year--0"]'), '2024');
  assert.equal(await page.inputValue('#q'), ''); // never in an employer's own question
  assert.ok(result.unfilled.includes('Field of study'));
  assert.ok(result.labels.includes('School') && !result.labels.includes('Discipline'));
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('a school with no match is cleared and closed, so the Degree list below it still fills (#142, live Greenhouse)', async () => {
  const page = await open(`<form>
    ${combo('school--0', 'School', ['Babes-Bolyai University', 'University of Bucharest'], true)}
    ${combo('degree--0', 'Degree', ["Associate's Degree", "Bachelor's Degree", 'Other'])}
    <button type="submit">Submit</button></form>${TYPEAHEAD}`);
  const result = await fillPage(page, null, { education: { school: 'ubb', degree: 'bachelors' } }, null);
  const picked = (id) => page.$eval(`[id="${id}"]`, (el) => el.dataset.picked ?? '');
  assert.equal(await picked('school--0'), ''); // "ubb" names no option: never guessed
  assert.equal(await page.inputValue('[id="school--0"]'), '');
  assert.equal(await picked('degree--0'), "Bachelor's Degree");
  assert.deepEqual(result.unfilled, ['School']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('equal-opportunity selects: decline unless an answer is saved, the saved one by its label, labels only reported (#142)', async () => {
  const page = await open(readFileSync(new URL('lever-4.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, { eeo: { gender: 'woman', disability: 'prefer_not' } }, null);
  const shown = (name) => page.$eval(`select[name="${name}"]`, (s) => s.selectedOptions[0]?.textContent.trim());
  assert.equal(await shown('eeo[gender]'), 'Female');
  assert.equal(await shown('eeo[race]'), 'Decline to self-identify');
  assert.equal(await shown('eeo[veteran]'), 'I decline to self-identify for protected veteran status');
  assert.equal(await shown('eeo[disability]'), 'I do not want to answer');
  // The answer itself is never reported, except in the read-back fields shown to the owner, where it is flagged.
  const { fields, ...reported } = result;
  assert.ok(!JSON.stringify(reported).includes('Female'));
  assert.ok(fields.filter((f) => /gender|race|veteran|disability/i.test(f.label)).every((f) => f.eeo === true));
  assert.equal(fields.find((f) => f.key === 'name:eeo[gender]')?.value, 'Female');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('Ashby education: a radio option mentioning school is not the School field; a placeholder-only School box is (#142, live Talos form)', async () => {
  const page = await open(`<form>
    <fieldset><label for="lvl">Highest level of education</label>
      <div><input type="radio" id="lvl-0" name="lvl"><label for="lvl-0">Primary school or below</label></div>
      <div><input type="radio" id="lvl-1" name="lvl"><label for="lvl-1">University degree</label></div></fieldset>
    <div style="position: relative"><label for="_systemfield_education_history-school">School</label>
      <input placeholder="Search schools..." role="combobox" aria-controls="s-list" data-search="1" data-all='["Babes-Bolyai University", "University of Bucharest"]'>
      <div id="s-list" style="position: absolute; top: 100%; left: 0; width: 600px; background: #fff; z-index: 5"></div></div>
    <button type="submit">Submit</button></form>${TYPEAHEAD}`);
  const result = await fillPage(page, null, { education: { school: 'Babes-Bolyai University' } }, null);
  assert.equal(await page.$$eval('input[name="lvl"]', (els) => els.findIndex((e) => e.checked)), -1); // the employer's own question
  assert.equal(await page.$eval('[placeholder="Search schools..."]', (el) => el.dataset.picked ?? ''), 'Babes-Bolyai University');
  assert.ok(!result.unfilled.includes('Primary school or below'));
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('Ashby equal-opportunity radio groups: the saved answer or the decline option, never a guess (#142, live Talos form)', async () => {
  // Ashby's markup: a fieldset whose first label is the question, one hidden-styled radio + label per option.
  const group = (q, id, options) =>
    `<fieldset><label for="${id}">${q}</label>` +
    options.map((o, i) => `<div><span><input type="radio" id="${id}-${i}" name="${id}" style="opacity:0;position:absolute"></span><label for="${id}-${i}">${o}</label></div>`).join('') +
    '</fieldset>';
  const page = await open(`<form>
    ${group('Gender', 'g', ['Male', 'Female', 'Prefer not to say'])}
    ${group('Ethnicity', 'e', ['White (English, Welsh, Scottish)', 'Asian or Asian British', 'Prefer not to say'])}
    ${group('Do you consider yourself to have a disability?', 'd', ['Yes', 'No'])}
    ${group('Do you need any adjustments for your interview?', 'a', ['Yes', 'No'])}
    ${group('Are you willing to relocate?', 'r', ['Yes', 'No'])}
    <button type="submit">Submit</button></form>`);
  const result = await fillPage(page, null, { eeo: { gender: 'woman' } }, null);
  const checked = (name) => page.$$eval(`input[name="${name}"]`, (els) => els.findIndex((e) => e.checked));
  assert.equal(await checked('g'), 1); // saved answer: Female
  assert.equal(await checked('e'), 2); // nothing saved: the decline option
  assert.equal(await checked('d'), -1); // nothing saved and no decline option: left for the user
  assert.equal(await checked('a'), -1); // an accommodation question is not equal-opportunity
  assert.equal(await checked('r'), -1); // an employer's own question is never touched
  assert.deepEqual(result.labels, ['Gender', 'Race']); // labels only, never the answer
  assert.deepEqual(result.unfilled, ['Disability']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('eeoChoice and educationChoice never guess', () => {
  assert.equal(eeoChoice('gender', ['Male', 'Female'], {}), -1); // no decline option
  assert.equal(eeoChoice('gender', ['Male', 'Female', 'Decline'], { gender: 'non_binary' }), -1); // not an option
  assert.equal(eeoChoice('race', ['East Asian', 'South Asian', 'Decline'], { race: 'asian' }), -1); // ambiguous
  assert.equal(eeoChoice('hispanic', ['Yes', 'No', 'Decline To Self Identify'], { race: 'white' }), 1);
  assert.equal(educationChoice(['Computer Science and Engineering', 'Computer Science Education'], ['Computer Science']), -1);
  assert.equal(educationChoice(['Other'], ['Other']), 0); // asked for
  // Ashby (live Talos form): name / country / website on three lines, and the list's accents differ from the user's
  assert.equal(educationChoice(['Bohai University\nChina\nbhu.edu.cn', 'Babeș-Bolyai University\nRomania\nubbcluj.ro'], ['Babes-Bolyai University']), 1);
  assert.equal(educationChoice(['University College London\nUnited Kingdom', 'University College London Qatar\nQatar'], ['University College London']), 0);
});

parallelTest('typeAnswer types into its own free-text field and re-runs the required check (redraft, #142)', async () => {
  const page = await open(`<form>
    <label for="question_4">Why Acme?</label><textarea id="question_4" name="question_4" required>Old draft</textarea>
    <label for="question_5">Pick</label><select id="question_5" name="question_5" required><option value=""></option><option>A</option></select>
    <button type="submit">Submit</button></form>`);
  const fields = await typeAnswer(page, 'question_4', 'New draft.');
  assert.deepEqual(fields.map((f) => [f.key, f.kind, f.value, f.required]), [
    ['name:question_4', 'long', 'New draft.', true],
    ['name:question_5', 'select', '', true]
  ]);
  assert.equal(await page.inputValue('#question_4'), 'New draft.');
  assert.equal(await typeAnswer(page, 'question_5', 'x'), null); // not free text
  assert.equal(await typeAnswer(page, 'question_9', 'x'), null); // not on the page
  await page.close();
});

parallelTest('the submit trap itself catches a click on Submit', async () => {
  const page = await open(GREENHOUSE);
  await page.click('button');
  assert.equal(await page.evaluate(() => window.__submitted), true);
  await page.close();
});

test('a form that navigates to another site mid-fill gets no CV and no typing there', async () => {
  // The form page sends the browser elsewhere while the fill waits for it to settle; the copy there must stay empty.
  const { LeftFormError } = await vite.ssrLoadModule('/src/lib/server/remoteApply/fill.ts');
  const form = (go) => `<form><label for="first_name">First Name</label><input id="first_name" name="first_name">
    <label for="resume">Resume/CV</label><input id="resume" type="file"></form>${go}${TRAP}`;
  const page = await browser.newPage();
  await page.route('**', (route) => {
    const host = new URL(route.request().url()).hostname;
    if (host === 'form.test') return route.fulfill({ contentType: 'text/html', body: form(`<script>setTimeout(() => (location.href = 'https://other.test/'), 50)</script>`) });
    if (host === 'other.test') return route.fulfill({ contentType: 'text/html', body: form('') });
    return route.abort();
  });
  await page.goto('https://form.test/');
  await assert.rejects(fillPage(page, null, PROFILE, CV), (e) => e instanceof LeftFormError);
  assert.equal(new URL(page.url()).hostname, 'other.test');
  assert.equal(await page.$eval('#resume', (el) => el.files.length), 0);
  assert.equal(await page.inputValue('#first_name'), '');
  await page.close();
});

test('optionChoice: exact first, else one whole-word prefix; never two, never a bare number (answer panel)', () => {
  const yes = ['Yes, I am authorized', 'No', 'Yesterday'];
  assert.equal(optionChoice(yes, 'yes'), 0);
  assert.equal(optionChoice(['Yes', 'Yes, I am authorized'], 'Yes'), 0); // exact wins
  assert.equal(optionChoice(['Yes, now', 'Yes, later'], 'Yes'), -1); // two candidates
  assert.equal(optionChoice(['Yesterday'], 'Yes'), -1);
  assert.equal(optionChoice(['  no. '], 'NO'), 0); // case, spaces and punctuation aside
  assert.equal(optionChoice(['3-5', '5+'], '3'), -1);
  assert.equal(optionChoice(['A'], ''), -1);
  assert.equal(optionChoice([], 'A'), -1);
});

parallelTest('planned answers fill radio groups and prefix-named options; two candidates fill nothing (answer panel)', async () => {
  const page = await open(`<form>
    <fieldset><legend>Willing to relocate?</legend>
      <input type="radio" id="r1" name="question_1" value="a"><label for="r1">Yes, I am authorized</label>
      <input type="radio" id="r2" name="question_1" value="b"><label for="r2">No</label></fieldset>
    <label for="question_2">Hybrid OK?</label>
    <select id="question_2" name="question_2"><option value="">--</option><option value="9">No, I do not need it</option><option value="8">Yes</option></select>
    <label for="question_3">Start?</label>
    <select id="question_3" name="question_3"><option value="">--</option><option>Now, full time</option><option>Now, part time</option></select>
    <button type="submit">Submit</button>
  </form>`);
  const field = (name, label, option_label) => ({ name, label, type: 'single_select', value: 'x', option_label });
  const plan = { ...GH_PLAN, fields: [field('question_1', 'Willing to relocate?', 'Yes'), field('question_2', 'Hybrid OK?', 'No'), field('question_3', 'Start?', 'Now')], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.isChecked('#r1'), true);
  assert.equal(await page.inputValue('#question_2'), '9');
  assert.equal(await page.inputValue('#question_3'), '');
  assert.deepEqual(result.unfilled, ['Start?']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('readFields: one field per question with its kind, key, options and value; hints make a combobox a dropdown (answer panel)', async () => {
  const page = await open(`<form>
    <label for="t">Full name</label><input id="t" name="full" value="Jane" required>
    <label for="l">Why us?</label><textarea id="l" name="why"></textarea>
    <label for="s">Country</label><select id="s" name="country" required><option value="">Select...</option><option>Romania</option><option>Spain</option></select>
    <fieldset aria-required="true"><legend>Remote?</legend>
      <input type="radio" id="r1" name="remote" value="y"><label for="r1">Yes</label>
      <input type="radio" id="r2" name="remote" value="n" checked><label for="r2">No</label></fieldset>
    <fieldset><legend>Languages</legend>
      <input type="checkbox" id="c1" name="langs[]" value="1" checked><label for="c1">English</label>
      <input type="checkbox" id="c2" name="langs[]" value="2"><label for="c2">French</label></fieldset>
    <input type="checkbox" id="ok" name="consent" required><label for="ok">I consent</label>
    <label for="q7">Office</label><input id="q7" role="combobox" aria-required="true" aria-describedby="q7-placeholder"><div id="q7-placeholder">Select...</div>
    <label for="loc">Location</label><input id="loc" role="combobox">
    <label for="gender">Gender</label><select id="gender" name="gender"><option value="">--</option><option>Female</option></select>
    <label for="f">Resume</label><input id="f" type="file" name="resume" required>
    <input type="hidden" name="token" value="x"><input id="gone" style="display:none" required>
    <button type="submit">Submit</button>
  </form>`);
  const fields = await readFields(page, { q7: ['London', 'Bucharest'] });
  assert.deepEqual(
    fields.map((f) => [f.key, f.label, f.kind, f.value, f.required, f.options ?? null, f.eeo ?? false]),
    [
      ['name:full', 'Full name', 'text', 'Jane', true, null, false],
      ['name:why', 'Why us?', 'long', '', false, null, false],
      ['name:country', 'Country', 'select', '', true, ['Romania', 'Spain'], false],
      ['name:remote', 'Remote?', 'radio', 'No', true, ['Yes', 'No'], false],
      ['name:langs[]', 'Languages', 'checks', ['English'], false, ['English', 'French'], false],
      ['name:consent', 'I consent', 'checkbox', '', true, null, false],
      ['id:q7', 'Office', 'select', '', true, ['London', 'Bucharest'], false],
      ['id:loc', 'Location', 'search', '', false, null, false],
      ['name:gender', 'Gender', 'select', '', false, ['Female'], true],
      ['name:resume', 'Resume', 'file', '', true, null, false]
    ]
  );
  await page.close();
});

test('a dropdown the form does not keep is reported for the user, not as filled (answer panel)', async () => {
  const page = await open(`<form>
    <label for="question_1">Authorized?</label>
    <select id="question_1" name="question_1" required onchange="setTimeout(() => (this.value = ''), 0)"><option value="">--</option><option value="1">Yes</option></select>
    <label for="question_2">Hybrid OK?</label>
    <select id="question_2" name="question_2" required><option value="">--</option><option value="0">No</option></select>
    <button type="submit">Submit</button></form>`);
  const field = (name, label, option_label) => ({ name, label, type: 'single_select', value: 'x', option_label });
  const plan = { ...GH_PLAN, fields: [field('question_1', 'Authorized?', 'Yes'), field('question_2', 'Hybrid OK?', 'No')], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.deepEqual(result.unfilled, ['Authorized?']);
  assert.deepEqual(result.labels, ['Hybrid OK?']);
  assert.equal(result.filled, 1);
  assert.deepEqual(result.required, ['Authorized?']);
  await page.close();
});

// Every kind the answer panel writes, plus a search list that filters as you type (like Greenhouse's location).
const PANEL_FORM = `<form>
  <label for="t">Full name</label><input id="t" name="full">
  <label for="l">Why us?</label><textarea id="l" name="why"></textarea>
  <label for="s">Country</label><select id="s" name="country"><option value="">Select...</option><option value="ro">Romania</option><option value="es">Spain</option></select>
  <fieldset><legend>Remote?</legend>
    <input type="radio" id="r1" name="remote" value="y"><label for="r1">Yes</label>
    <input type="radio" id="r2" name="remote" value="n"><label for="r2">No</label></fieldset>
  <fieldset><legend>Languages</legend>
    <input type="checkbox" id="c1" name="langs[]" value="1" checked><label for="c1">English</label>
    <input type="checkbox" id="c2" name="langs[]" value="2"><label for="c2">French</label></fieldset>
  <input type="checkbox" id="ok" name="consent"><label for="ok">I consent</label>
  <label for="loc">Location</label><input id="loc" role="combobox" aria-controls="locs">
  <ul id="locs"></ul>
  <label for="f">Cover letter</label><input id="f" type="file" name="cover">
  <button type="submit">Submit</button>
</form>
<script>
  const loc = document.getElementById('loc');
  const list = document.getElementById('locs');
  loc.addEventListener('input', () => {
    list.innerHTML = '';
    if (!loc.value) return;
    for (const city of ['London, UK', 'Londonderry, UK', 'Bucharest, RO'].filter((c) => c.toLowerCase().startsWith(loc.value.toLowerCase()))) {
      const li = document.createElement('li');
      li.setAttribute('role', 'option');
      li.textContent = city;
      li.onclick = () => { loc.value = city; list.innerHTML = ''; };
      list.append(li);
    }
  });
</script>`;

parallelTest('writeField: each kind takes the answer, and the field comes back as the form now holds it (answer panel)', async () => {
  const page = await open(PANEL_FORM);
  assert.equal((await writeField(page, 'name:full', 'Jane Doe')).value, 'Jane Doe');
  assert.equal((await writeField(page, 'name:why', 'Because.')).value, 'Because.');
  assert.equal((await writeField(page, 'name:country', 'Spain')).value, 'Spain');
  assert.equal(await page.inputValue('#s'), 'es');
  assert.equal((await writeField(page, 'name:remote', 'No')).value, 'No');
  assert.equal(await page.isChecked('#r2'), true);
  assert.deepEqual((await writeField(page, 'name:langs[]', ['French'])).value, ['French']); // the whole set, as chosen
  assert.equal(await page.isChecked('#c1'), false);
  assert.equal((await writeField(page, 'name:consent', 'yes')).value, 'yes');
  assert.deepEqual(await searchField(page, 'id:loc', 'Lond'), ['London, UK', 'Londonderry, UK']);
  assert.equal(await page.inputValue('#loc'), ''); // the search leaves nothing typed
  assert.equal((await writeField(page, 'id:loc', 'London, UK')).value, 'London, UK');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField refuses unknown or shared keys, values that are not options, files and wrong shapes (answer panel)', async () => {
  const page = await open(PANEL_FORM + `<label for="d1">Dup</label><input id="d1" name="dup"><label for="d2">Dup</label><input id="d2" name="dup">`);
  assert.equal(await writeField(page, 'name:missing', 'x'), null);
  assert.equal(await writeField(page, 'label:dup', 'x'), null); // two fields, one key
  assert.equal(await writeField(page, 'name:country', 'France'), null);
  assert.equal(await writeField(page, 'name:country', ''), null);
  assert.equal(await writeField(page, 'name:remote', 'Maybe'), null);
  assert.equal(await writeField(page, 'name:langs[]', ['German']), null);
  assert.equal(await writeField(page, 'name:langs[]', []), null);
  assert.equal(await writeField(page, 'name:consent', 'true'), null);
  assert.equal(await writeField(page, 'name:full', ['a']), null);
  assert.equal(await writeField(page, 'name:cover', 'x'), null);
  assert.equal(await writeField(page, 'id:loc', ' '), null);
  assert.equal(await searchField(page, 'name:full', 'x'), null); // not a search field
  assert.equal(await page.inputValue('#s'), '');
  assert.equal(await page.inputValue('#t'), '');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('writeField stops before its next write once the page has left the form (answer panel)', async () => {
  const group = (go) => `<form><fieldset><legend>Languages</legend>
    <input type="checkbox" id="c1" name="langs[]" value="1" checked ${go}><label for="c1">English</label>
    <input type="checkbox" id="c2" name="langs[]" value="2"><label for="c2">French</label></fieldset></form>${TRAP}`;
  const page = await browser.newPage();
  await page.route('**', (route) => {
    const host = new URL(route.request().url()).hostname;
    if (host === 'form.test') return route.fulfill({ contentType: 'text/html', body: group(`onchange="location.href = 'https://other.test/'"`) });
    if (host === 'other.test') return route.fulfill({ contentType: 'text/html', body: group('') });
    return route.abort();
  });
  await page.goto('https://form.test/');
  await assert.rejects(writeField(page, 'name:langs[]', ['French']), (e) => e instanceof LeftFormError);
  assert.equal(new URL(page.url()).hostname, 'other.test');
  assert.equal(await page.isChecked('#c2'), false); // nothing ticked on the other site
  await page.close();
});

parallelTest('writeField: a checkbox list touches only the boxes that change; a search pick types the query again (live check)', async () => {
  const page = await open(PANEL_FORM + `<script>
    window.__changes = 0;
    document.querySelectorAll('[name="langs[]"]').forEach((b) => b.addEventListener('change', () => window.__changes++));
  </script>`);
  // English is already ticked: adding French changes one box, not both.
  assert.deepEqual((await writeField(page, 'name:langs[]', ['English', 'French'])).value, ['English', 'French']);
  assert.equal(await page.evaluate(() => window.__changes), 1);
  // The option's full text is not what was searched; the query brings the list back and the option is picked by name.
  assert.equal((await writeField(page, 'id:loc', 'Londonderry, UK', {}, 'Lond')).value, 'Londonderry, UK');
  // An empty search lists the options as the list opens: this list shows nothing until you type.
  assert.deepEqual(await searchField(page, 'id:loc', ''), []);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// #200: the answer panel sends back an option exactly as it showed it; only the one live option shown that way, in
// the same case, is chosen. C++, C# and C (or 3 and 3+) are one option each, never the first of a loose match.
// A list stand-in whose options each carry their own id (data-id), so the test sees which element was clicked, not
// just its text. Opening shows every option (data-search: none until typed); typing rebuilds the list with new
// elements, after data-delay ms if set, reversed with data-reverse. Every option click is logged in __optionClicks.
const OPTION_LIST = `<script>
  window.__optionClicks = [];
  for (const input of document.querySelectorAll('[data-options]')) {
    const list = document.getElementById(input.getAttribute('aria-controls'));
    const all = JSON.parse(input.dataset.options);
    const textOf = (html) => { const d = document.createElement('div'); d.innerHTML = html; return d.textContent.toLowerCase(); };
    const render = () => {
      const items = all.filter(([, html]) => textOf(html).includes(input.value.toLowerCase()));
      if (input.dataset.reverse && input.value) items.reverse();
      list.innerHTML = '';
      for (const [id, html] of items) {
        const li = document.createElement('li');
        li.setAttribute('role', 'option');
        li.dataset.id = id;
        li.innerHTML = html;
        li.addEventListener('click', () => { window.__optionClicks.push(id); input.dataset.picked = id; input.value = ''; list.innerHTML = ''; });
        list.append(li);
      }
    };
    input.addEventListener('click', () => { if (!input.dataset.search) render(); });
    input.addEventListener('input', () => (input.dataset.delay ? setTimeout(render, Number(input.dataset.delay)) : render()));
    input.addEventListener('keydown', (e) => { if (e.key === 'Escape') list.innerHTML = ''; });
  }
</script>`;
/** `options`: [id, html] pairs. */
const optionCombo = (id, label, options, attrs = '') =>
  `<label for="${id}">${label}</label><input id="${id}" role="combobox" aria-controls="${id}-list" ${attrs} data-options='${JSON.stringify(options).replaceAll("'", '&#39;')}'><ul id="${id}-list"></ul>`;
const picked = (page, id) => page.$eval(`#${id}`, (el) => el.dataset.picked ?? '');
const optionClicks = (page) => page.evaluate(() => window.__optionClicks);

parallelTest('writeField (answer panel) selects the one native option whose label is exactly the answer: C++/C#/C, 3/3+, case; options re-rendered since the panel read them (#200)', async () => {
  const blank = '<option value="">Select...</option>';
  const page = await open(`<form>
    <label for="lang">Language</label><select id="lang" name="lang">${blank}<option value="cpp">C++</option><option value="cs">C#</option><option value="c">C</option></select>
    <label for="years">Years of Rust</label><select id="years" name="years">${blank}<option value="3p">3+</option><option value="3">3</option><option value="13">1-3</option></select>
    <label for="jvm">Main language</label><select id="jvm" name="jvm">${blank}<option value="lower">java</option><option value="upper">Java</option></select>
    <button type="submit">Submit</button></form>
    <script>window.__changes = 0; document.addEventListener('change', () => window.__changes++);</script>`);
  assert.deepEqual((await readFields(page)).find((f) => f.key === 'name:lang').options, ['C++', 'C#', 'C']);
  // The form rebuilds the list after the panel read it: the answer is found by its label among the options now there.
  await page.$eval('#lang', (s, b) => (s.innerHTML = `${b}<option value="c">C</option><option value="cpp">C++</option><option value="cs">C#</option>`), blank);
  for (const [answer, value] of [['C#', 'cs'], ['C', 'c'], ['C++', 'cpp']]) {
    assert.equal((await writeField(page, 'name:lang', answer)).value, answer, answer);
    assert.equal(await page.inputValue('#lang'), value, answer);
  }
  for (const [answer, value] of [['3', '3'], ['3+', '3p']]) {
    assert.equal((await writeField(page, 'name:years', answer)).value, answer, answer);
    assert.equal(await page.inputValue('#years'), value, answer);
  }
  assert.equal((await writeField(page, 'name:jvm', 'Java')).value, 'Java'); // its own case, not the first "java"
  assert.equal(await page.inputValue('#jvm'), 'upper');
  assert.equal(await page.evaluate(() => window.__changes), 6); // one write per answer
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField (answer panel) leaves a native select alone when the label is on two options or only in another case (#200)', async () => {
  const page = await open(`<form>
    <label for="lang">Language</label><select id="lang" name="lang"><option value="">Select...</option><option value="j1">Java</option><option value="j2">Java</option><option value="k">Kotlin</option></select>
    <button type="submit">Submit</button></form>
    <script>window.__changes = 0; document.addEventListener('change', () => window.__changes++);</script>`);
  for (const answer of ['Java', 'java', 'JAVA', 'Kotlin ', 'Go']) {
    assert.equal((await writeField(page, 'name:lang', answer))?.value ?? '', '', JSON.stringify(answer));
    assert.equal(await page.inputValue('#lang'), '', JSON.stringify(answer));
  }
  assert.equal(await page.evaluate(() => window.__changes), 0); // nothing written, not even for a moment
  assert.equal((await writeField(page, 'name:lang', 'Kotlin')).value, 'Kotlin'); // the one Kotlin still takes
  assert.equal(await page.inputValue('#lang'), 'k');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField (answer panel) clicks the one search option shown exactly as the answer: C++/C#/C, 3/3+, the matching case even when not first (#200)', async () => {
  const page = await open(`<form>
    ${optionCombo('lang', 'Language', [['cpp', 'C++'], ['cs', 'C#'], ['c', 'C']])}
    ${optionCombo('years', 'Years of Rust', [['3p', '3+'], ['3', '3']])}
    ${optionCombo('jvm', 'Main language', [['lower', 'java'], ['upper', 'Java']])}
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  for (const [answer, id] of [['C#', 'cs'], ['C', 'c'], ['C++', 'cpp']]) {
    assert.equal((await writeField(page, 'id:lang', answer, {}, 'C')).value, answer, answer);
    assert.equal(await picked(page, 'lang'), id, answer);
  }
  for (const [answer, id] of [['3', '3'], ['3+', '3p']]) {
    assert.equal((await writeField(page, 'id:years', answer, {}, '3')).value, answer, answer);
    assert.equal(await picked(page, 'years'), id, answer);
  }
  assert.equal((await writeField(page, 'id:jvm', 'Java', {}, 'ja')).value, 'Java');
  assert.equal(await picked(page, 'jvm'), 'upper');
  assert.deepEqual(await optionClicks(page), ['cs', 'c', 'cpp', '3', '3p', 'upper']); // one click per answer, on its own option
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField (answer panel) clicks no search option that is listed twice, only in another case, or missing (#200)', async () => {
  const page = await open(`<form>
    ${optionCombo('lang', 'Language', [['j1', 'Java'], ['j2', 'Java'], ['k', 'Kotlin'], ['r', 'rust']])}
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  for (const answer of ['Java', 'JAVA', 'Rust', 'Go']) {
    assert.equal((await writeField(page, 'id:lang', answer, {}, ''))?.value ?? '', '', answer);
    assert.equal(await picked(page, 'lang'), '', answer);
    assert.equal(await page.inputValue('#lang'), '', answer); // nothing left typed
  }
  assert.deepEqual(await optionClicks(page), []);
  assert.equal((await writeField(page, 'id:lang', 'Kotlin', {}, '')).value, 'Kotlin'); // the one Kotlin still takes
  assert.deepEqual(await optionClicks(page), ['k']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField (answer panel) takes a search option as searchField showed it: spaces collapsed, cut at 200 characters, punctuation kept (#200)', async () => {
  const shared = 'Lorem ipsum dolor '.repeat(12); // 216 characters: two options that read the same up to the cut
  const other = 'Consectetur adipiscing '.repeat(9); // cut mid-word
  const page = await open(`<form>
    ${optionCombo('school', 'Which university did you attend', [
      ['ubb', 'Babeș-Bolyai University<br>Romania'],
      ['long1', `${shared}alpha`],
      ['long2', `${shared}beta`],
      ['long3', `${other}gamma`],
      ['plus', 'C++ / Go'],
      ['plain', 'C / Go']
    ])}
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  const shown = await searchField(page, 'id:school', '');
  assert.deepEqual(shown, ['Babeș-Bolyai University Romania', shared.slice(0, 200), shared.slice(0, 200), other.slice(0, 200), 'C++ / Go', 'C / Go']);
  const write = async (i) => (await writeField(page, 'id:school', shown[i], {}, ''))?.value ?? '';
  assert.equal(await write(1), ''); // two options shown the same way: neither is clicked
  assert.equal(await picked(page, 'school'), '');
  for (const [i, id] of [[0, 'ubb'], [3, 'long3'], [5, 'plain'], [4, 'plus']]) {
    assert.equal(await write(i), shown[i], id);
    assert.equal(await picked(page, 'school'), id);
  }
  assert.deepEqual(await optionClicks(page), ['ubb', 'long3', 'plain', 'plus']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('writeField (answer panel): a dropdown with plan options clicks its exact live option, never a looser one listed first; one the live list lacks is not clicked (#200)', async () => {
  const page = await open(`<form>
    ${optionCombo('q5', 'Preferred language', [['cpp', 'C++'], ['cs', 'C#'], ['lower', 'java'], ['upper', 'Java']])}
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  const hints = { q5: ['C++', 'C#', 'java', 'Java', 'Rust'] };
  assert.equal((await readFields(page, hints))[0].kind, 'select');
  assert.equal((await writeField(page, 'id:q5', 'C#', hints)).value, 'C#');
  assert.equal(await picked(page, 'q5'), 'cs');
  assert.equal((await writeField(page, 'id:q5', 'Java', hints)).value, 'Java');
  assert.equal(await picked(page, 'q5'), 'upper');
  assert.equal((await writeField(page, 'id:q5', 'Rust', hints))?.value ?? '', ''); // offered by the plan, not by the form
  assert.deepEqual(await optionClicks(page), ['cs', 'upper']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('writeField (answer panel): a search list that loads after typing, in another order, gets its exact option clicked (#200)', async () => {
  const page = await open(`<form>
    ${optionCombo('lang', 'Language', [['cpp', 'C++'], ['cs', 'C#'], ['c', 'C']], 'data-search="1" data-delay="150" data-reverse="1"')}
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  for (const [answer, id] of [['C#', 'cs'], ['C++', 'cpp'], ['C', 'c']]) {
    assert.equal((await writeField(page, 'id:lang', answer, {}, 'C')).value, answer, answer);
    assert.equal(await picked(page, 'lang'), id, answer);
  }
  assert.deepEqual(await optionClicks(page), ['cs', 'cpp', 'c']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('fillPage keeps reusing a saved answer by the loose match: another case, or the leading word of one option (#200)', async () => {
  const page = await open(`<form>
    ${optionCombo('office', 'Nearest office', [['ber', 'Berlin, Germany'], ['bern', 'Bern, Switzerland']])}
    <label for="relocate">Willing to relocate?</label><select id="relocate" name="relocate"><option value="">--</option><option value="y">Yes, happily</option><option value="n">No</option></select>
    <button type="submit">Submit</button></form>${OPTION_LIST}`);
  const result = await fillPage(page, null, {}, null, savedAnswers([['Nearest office', 'berlin, germany'], ['Willing to relocate?', 'yes']]));
  assert.equal(await picked(page, 'office'), 'ber');
  assert.equal(await page.inputValue('#relocate'), 'y');
  assert.deepEqual(result.remembered.map((r) => r.label).sort(), ['Nearest office', 'Willing to relocate?']);
  assert.deepEqual(result.unfilled, []);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// fill-fact-answers, part C: rule fixes, no AI.
parallelTest('Palantir (Lever): the university and intended graduation year dropdowns fill; high-school questions stay empty', async () => {
  const page = await open(readFileSync(new URL('lever-1.html', FIXTURES), 'utf8'));
  const profile = { ...PROFILE, education: { school: 'Aalto University', graduation_year: '2026' } };
  const result = await fillPage(page, null, profile, CV);
  const value = (start) => result.fields.find((f) => f.label.startsWith(start))?.value;
  assert.equal(value('Which university are you currently attending'), 'Aalto University');
  assert.equal(value('Please include your intended graduation year'), '2026');
  assert.equal(value('High School Name'), '');
  assert.equal(value('Year of High School Graduation'), '');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a university not in the list leaves the question empty, never "Other" (Lever)', async () => {
  const page = await open(readFileSync(new URL('lever-1.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, { ...PROFILE, education: { school: 'University College London' } }, CV);
  assert.equal(result.fields.find((f) => f.label.startsWith('Which university'))?.value, '');
  assert.ok(result.unfilled.includes('School'));
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a short "High School" field never takes the profile school or year; the real School field does', async () => {
  const page = await open(`<form>
    <label for="hs">High School Name</label><input id="hs">
    <label for="hsy">Year of high school graduation</label><input id="hsy">
    <label for="sc">School</label><input id="sc">
    <label for="gy">Year of graduation</label><input id="gy">
    <button type="submit">Submit</button></form>`);
  await fillPage(page, null, { education: { school: 'Aalto University', graduation_year: '2026' } }, null);
  assert.equal(await page.inputValue('#hs'), '');
  assert.equal(await page.inputValue('#hsy'), '');
  assert.equal(await page.inputValue('#sc'), 'Aalto University');
  assert.equal(await page.inputValue('#gy'), '2026');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('locationChoice: the city, narrowed by the rest of the location; never a guess', () => {
  const london = ['London, England, United Kingdom', 'London, Ontario, Canada', 'Londonderry, Northern Ireland, United Kingdom'];
  assert.equal(locationChoice(london, 'London, United Kingdom'), 0);
  assert.equal(locationChoice(london, 'London, Canada'), 1);
  assert.equal(locationChoice(london, 'London, UK'), -1); // no country aliases
  assert.equal(locationChoice(london, 'London'), -1); // two Londons
  assert.equal(locationChoice(['Bucharest, Romania', 'Londonderry, Northern Ireland'], 'London'), -1); // not a prefix of a word
  assert.equal(locationChoice(['Bucharest, Romania'], 'Bucharest'), 0);
  assert.equal(locationChoice(['Bucharest, Romania'], ''), -1);
});

test('locationChoice: even the only qualified city must agree with the profile qualifiers', () => {
  const profile = 'London, Ontario, Canada';
  assert.equal(locationChoice(['London, England, United Kingdom'], profile), -1);
  assert.equal(locationChoice(['London, Ontarioville, Canada'], profile), -1); // qualifiers are whole words
  assert.equal(locationChoice(['London, Ontario, Canada'], profile), 0);
  assert.equal(locationChoice(['London'], profile), 0); // bare city offers no conflicting information
  assert.equal(locationChoice(['London, Ontario, Canada'], 'London'), 0); // no profile qualifiers to check
});

test('locationChoice: qualifiers are matched only after the city, never inside it', () => {
  const profile = 'Kansas City, Kansas, United States';
  assert.equal(locationChoice(['Kansas City, Missouri, United States'], profile), -1); // "Kansas" is only in the city
  const both = ['Kansas City, Missouri, United States', 'Kansas City, Kansas, United States'];
  assert.equal(locationChoice(both, profile), 1);
  assert.equal(locationChoice(both, 'Kansas City, Missouri, United States'), 0);
});

test('a location lookup leaves a sole conflicting city for review, but still picks matching or bare cities', async () => {
  const profile = { location: 'London, Ontario, Canada' };
  const scenarios = [
    ['London, England, United Kingdom', ''],
    ['London, Ontario, Canada', 'London, Ontario, Canada'],
    ['London', 'London']
  ];
  for (const [option, wanted] of scenarios) {
    const page = await open(`<form>${combo('candidate-location', 'Location (City)', [option], true)}<button type="submit">Submit</button></form>${TYPEAHEAD}`);
    try {
      const result = await fillPage(page, null, profile, null);
      assert.equal(await page.$eval('#candidate-location', (el) => el.dataset.picked ?? ''), wanted, option);
      assert.equal(result.unfilled.includes('Location (City)'), !wanted);
      assert.equal(await page.inputValue('#candidate-location'), '');
      assert.equal(await page.evaluate(() => window.__submitted), false);
    } finally {
      await page.close();
    }
  }
});

test('a location lookup searches the city and picks the one matching option, or none (Greenhouse "Location (City)")', async () => {
  const options = ['London, England, United Kingdom', 'London, Ontario, Canada', 'Londonderry, Northern Ireland, United Kingdom'];
  for (const [location, wanted] of [['London, United Kingdom', options[0]], ['London, UK', '']]) {
    const page = await open(`<form>${combo('candidate-location', 'Location (City)', options, true)}<button type="submit">Submit</button></form>${TYPEAHEAD}`);
    const result = await fillPage(page, null, { location }, null);
    assert.equal(await page.$eval('#candidate-location', (el) => el.dataset.picked ?? ''), wanted, location);
    assert.equal(result.unfilled.includes('Location (City)'), !wanted);
    assert.equal(await page.evaluate(() => window.__submitted), false);
    await page.close();
  }
});

parallelTest('saved Cloudflare form: "Location (City)" is taken by the location rule, as a lookup (greenhouse-4)', async () => {
  const page = await open(readFileSync(new URL('greenhouse-4.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, PROFILE, CV);
  // Offline the lookup has no options to show, so it is attempted and reported for the user.
  assert.ok(result.unfilled.includes('Location (City)'));
  assert.ok(!result.labels.includes('Location (City)'));
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// fill-fact-answers, FR-3: saved answers by the same question text, on every platform.
const savedAnswers = (pairs) => new Map(pairs.map(([q, a]) => [normalizeQuestion(q), a]));

parallelTest('Palantir (Lever, no plan): saved answers fill text, dropdown and radio questions; a non-option stays empty; sponsorship is left to check', async () => {
  const page = await open(readFileSync(new URL('lever-1.html', FIXTURES), 'utf8'));
  const saved = savedAnswers([
    ['Current location', 'London'],
    ['please tell us how you heard about this internship opportunity', 'friend or family'], // any case and punctuation
    ['Do you have any, or anticipate any upcoming offer deadlines?', 'No'],
    ['Are you legally authorized to work in the country for which you are applying?', 'Maybe'],
    ['Will you now or in the future require sponsorship for employment visa status (e.g., H-1B, etc.)?', 'no']
  ]);
  const result = await fillPage(page, null, PROFILE, CV, saved);
  const value = (start) => result.fields.find((f) => f.label.startsWith(start))?.value;
  assert.equal(value('Current location'), 'London');
  assert.equal(value('Please tell us how you heard'), 'Friend or Family');
  assert.equal(value('Do you have any, or anticipate'), 'No');
  // Right-to-work questions: never typed from memory (the country may differ); the saved option is offered to check.
  assert.equal(value('Will you now or in the future require sponsorship'), '');
  assert.equal(value('Are you legally authorized'), '');
  const sponsorship = result.fields.find((f) => f.label.startsWith('Will you now or in the future require sponsorship'));
  assert.deepEqual(result.review, [{ key: sponsorship.key, value: 'No' }]); // "Maybe" is no option, so not offered
  assert.ok(!result.unfilled.some((l) => /sponsorship|authorized/.test(l)));
  const remembered = result.remembered.map((r) => r.label);
  assert.ok(remembered.includes('Current location') && result.remembered.every((r) => !r.similar));
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('Ashby: a saved salary is never typed (the currency may differ), only offered to check', async () => {
  const label = 'What is your target annual salary (gross)?';
  const page = await open(readFileSync(new URL('ashby-1.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, PROFILE, CV, savedAnswers([[label, '60000']]));
  const salary = result.fields.find((f) => f.label === label);
  assert.equal(salary.value, '');
  assert.deepEqual(result.review, [{ key: salary.key, value: '60000' }]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('Ashby: a saved answer that is not salary fills its question by the same text; text a number box refuses is left', async () => {
  const page = await open(`<form><label for="y">Years of professional experience</label><input id="y" name="years" type="number" required>
    <button type="submit">Submit</button></form>`);
  const result = await fillPage(page, null, {}, null, savedAnswers([['Years of professional experience', '3']]));
  assert.equal(await page.inputValue('#y'), '3');
  await page.fill('#y', '');
  const refused = await fillPage(page, null, {}, null, savedAnswers([['Years of professional experience', 'three']]));
  assert.equal(await page.inputValue('#y'), '');
  assert.ok(refused.unfilled.includes('Years of professional experience') && result.remembered.length === 1);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('a saved answer to a search question picks that exact option; one the list does not have stays for the user', async () => {
  const options = ['Berlin, Germany', 'Bern, Switzerland', 'Berlin, New Hampshire, United States'];
  for (const [answer, wanted] of [['Berlin, Germany', 'Berlin, Germany'], ['Atlantis', '']]) {
    const page = await open(`<form>${combo('office', 'Nearest office', options, true)}<button type="submit">Submit</button></form>${TYPEAHEAD}`);
    const result = await fillPage(page, null, {}, null, savedAnswers([['Nearest office', answer]]));
    assert.equal(await page.$eval('#office', (el) => el.dataset.picked ?? ''), wanted, answer);
    assert.equal(result.unfilled.includes('Nearest office'), !wanted);
    assert.equal(result.remembered.length, wanted ? 1 : 0);
    assert.equal(await page.evaluate(() => window.__submitted), false);
    await page.close();
  }
});

parallelTest('saved essay answers are offered to check, never typed (long text)', async () => {
  const page = await open(`<form><label for="t">Teach us something!</label><textarea id="t" name="teach" required></textarea>
    <button type="submit">Submit</button></form>`);
  const result = await fillPage(page, null, {}, null, savedAnswers([['Teach us something!', 'How B-trees split.']]));
  assert.equal(await page.inputValue('#t'), '');
  assert.deepEqual(result.review.map((r) => r.value), ['How B-trees split.']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('saved answers never fill equal-opportunity, essay or already answered questions', async () => {
  const page = await open(`<form>
    <label for="g">Gender</label><select id="g" required><option value=""></option><option>Woman</option><option>Man</option></select>
    <label for="w">Why do you want to work here?</label><textarea id="w" name="question_1" required></textarea>
    <label for="n">Notice period</label><input id="n" value="2 weeks" required>
    <button type="submit">Submit</button></form>`);
  const plan = { version: 1, platform: 'greenhouse', posting_url: null, fields: [], for_user: [{ name: 'question_1', label: 'Why do you want to work here?', reason: 'open_ended' }] };
  const saved = savedAnswers([['Gender', 'Woman'], ['Why do you want to work here?', 'Saved essay'], ['Notice period', '1 month']]);
  await fillPage(page, plan, {}, null, saved);
  assert.equal(await page.$eval('#g', (s) => s.value), '');
  assert.equal(await page.inputValue('#w'), '');
  assert.equal(await page.inputValue('#n'), '2 weeks');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('profileKeys lists the fields filled from the profile, and only those', async () => {
  const page = await open(readFileSync(new URL('lever-1.html', FIXTURES), 'utf8'));
  const result = await fillPage(page, null, PROFILE, CV, savedAnswers([['Current location', 'London']]));
  const byKey = new Map(result.fields.map((f) => [f.key, f.label]));
  const labels = result.profileKeys.map((k) => byKey.get(k));
  assert.ok(labels.some((l) => /email/i.test(l)), labels.join(' | '));
  assert.ok(!labels.includes('Current location')); // a saved answer, not a profile value
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Stricter reuse (spec FR-5): salary and right-to-work answers depend on the job's country and currency.
const SPONSOR = 'Will you now or in the future require sponsorship for employment visa status?';
const AUTHORIZED = 'Are you legally authorized to work in the country for which you are applying?';
// Two synthetic postings in different countries, asking the very same questions.
const posting = (country, currency) => `<form><h1>Platform Engineer, ${country}</h1>
  <label for="first_name">First Name</label><input id="first_name" name="first_name">
  <label for="question_1">${AUTHORIZED}</label>
  <select id="question_1" name="question_1" required><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
  <label for="question_2">${SPONSOR}</label>
  <select id="question_2" name="question_2" required><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
  <label for="question_3">Expected salary (${currency})</label><input id="question_3" name="question_3" required>
  <label for="question_4">LinkedIn Profile</label><input id="question_4" name="question_4">
  <button type="submit">Submit application</button></form>`;
// A plan cached before the rule: the Settings answers planned for both right-to-work questions.
const oldPlan = (currency) => ({
  ...GH_PLAN,
  fields: [
    { name: 'question_1', label: AUTHORIZED, type: 'single_select', value: 1, option_label: 'Yes' },
    { name: 'question_2', label: SPONSOR, type: 'single_select', value: 0, option_label: 'No' },
    { name: 'question_4', label: 'LinkedIn Profile', type: 'short_text', value: 'https://linkedin.com/in/jane' }
  ],
  for_user: [{ name: 'question_3', label: `Expected salary (${currency})`, reason: 'no_confident_answer' }]
});

parallelTest('two countries, the same sponsorship wording, an old plan with Settings answers: no right-to-work answer is typed or offered; safe prefill still is', async () => {
  for (const [country, currency] of [['Germany', 'EUR'], ['United States', 'USD']]) {
    const page = await open(posting(country, currency));
    const plan = oldPlan(currency);
    const result = await fillPage(page, plan, PROFILE, null, applyMemory(plan, [], false));
    assert.equal(await page.inputValue('#question_1'), '', country);
    assert.equal(await page.inputValue('#question_2'), '', country);
    assert.equal(await page.inputValue('#question_3'), '', country);
    assert.equal(await page.inputValue('#question_4'), 'https://linkedin.com/in/jane'); // a planned, exact answer
    assert.equal(await page.inputValue('#first_name'), 'Jane');
    assert.deepEqual(result.review, []); // a global Settings default is not offered as this country's answer
    assert.deepEqual(result.required, [AUTHORIZED, SPONSOR, `Expected salary (${currency})`]); // left in Needs you
    assert.equal(await page.evaluate(() => window.__submitted), false);
    await page.close();
  }
});

parallelTest('saved answers to the same sponsorship, right-to-work and salary questions from another posting are only offered to check (drafting off)', async () => {
  const memory = [
    { id: 1, question_key: normalizeQuestion(SPONSOR), answer: 'No' }, // given on the German posting
    { id: 2, question_key: normalizeQuestion(AUTHORIZED), answer: 'Yes' },
    { id: 3, question_key: normalizeQuestion('Expected salary (USD)'), answer: '70000' }
  ];
  const page = await open(posting('United States', 'USD'));
  const plan = oldPlan('USD');
  Object.assign(plan.for_user[0], { memory_id: 3, memory_match: 'exact' });
  const result = await fillPage(page, plan, PROFILE, null, applyMemory(plan, memory, false));
  for (const id of ['#question_1', '#question_2', '#question_3']) assert.equal(await page.inputValue(id), '', id);
  assert.deepEqual(result.review, [
    { key: 'name:question_1', value: 'Yes' },
    { key: 'name:question_2', value: 'No' },
    { key: 'name:question_3', value: '70000' }
  ]);
  assert.deepEqual(result.remembered, []);
  assert.equal(await page.inputValue('#question_4'), 'https://linkedin.com/in/jane');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('old similar links: with drafting off never used, not even offered; with it on, salary and right-to-work ones are only offered', async () => {
  const html = `<form>
    <label for="question_5">Expected salary (USD)</label><input id="question_5" name="question_5" required>
    <label for="question_6">Do you have the right to work in the United States?</label>
    <select id="question_6" name="question_6" required><option value="">--</option><option>Yes</option><option>No</option></select>
    <label for="question_7">When could you start?</label><input id="question_7" name="question_7" required>
    <label for="question_8">Notice period</label><input id="question_8" name="question_8" required>
    <button type="submit">Submit application</button></form>`;
  const memory = [
    { id: 1, question_key: 'what are your salary expectations', answer: '65,000 EUR' },
    { id: 2, question_key: 'do you have the right to work in the uk', answer: 'Yes' },
    { id: 3, question_key: 'when can you start', answer: 'From March' },
    { id: 4, question_key: 'notice period', answer: '1 month' }
  ];
  const link = (name, label, memory_id, memory_match = 'similar') => ({ name, label, reason: 'no_confident_answer', memory_id, memory_match });
  const plan = () => ({
    ...GH_PLAN,
    fields: [],
    for_user: [
      link('question_5', 'Expected salary (USD)', 1),
      link('question_6', 'Do you have the right to work in the United States?', 2),
      link('question_7', 'When could you start?', 3),
      link('question_8', 'Notice period', 4, 'exact')
    ]
  });
  const values = (page) => Promise.all(['#question_5', '#question_6', '#question_7', '#question_8'].map((id) => page.inputValue(id)));

  let page = await open(html);
  let p = plan();
  let result = await fillPage(page, p, {}, null, applyMemory(p, memory, false));
  assert.deepEqual(await values(page), ['', '', '', '1 month']); // only the same question text
  assert.deepEqual(result.review, []);
  assert.deepEqual(result.remembered, [{ label: 'Notice period', similar: false }]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();

  page = await open(html);
  p = plan();
  result = await fillPage(page, p, {}, null, applyMemory(p, memory, true));
  assert.deepEqual(await values(page), ['', '', 'From March', '1 month']);
  assert.deepEqual(result.review, [
    { key: 'name:question_5', value: '65,000 EUR' },
    { key: 'name:question_6', value: 'Yes' }
  ]);
  assert.deepEqual(result.remembered, [{ label: 'When could you start?', similar: true }, { label: 'Notice period', similar: false }]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a profile value never goes into a short right-to-work field ("Visa city")', async () => {
  const page = await open(`<form><label for="v">Visa city</label><input id="v"><label for="c">City</label><input id="c">
    <button type="submit">Submit</button></form>`);
  await fillPage(page, null, { location: 'London, UK' }, null);
  assert.equal(await page.inputValue('#v'), '');
  assert.equal(await page.inputValue('#c'), 'London, UK');
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Review of revision 2: a cached plan keeps the field name while the employer rewords the question behind it.
parallelTest('a stale plan: answers planned, drafted or saved for a question the page no longer asks are never typed or offered; unchanged ones still fill', async () => {
  const yesNo = '<option value="">--</option><option value="1">Yes</option><option value="0">No</option>';
  const page = await open(`<form>
    <label for="question_3">LinkedIn Profile</label><input id="question_3" name="question_3">
    <label for="question_4">Willing to relocate?</label><select id="question_4" name="question_4">${yesNo}</select>
    <label for="question_7">Expected salary (USD)</label><input id="question_7" name="question_7" required>
    <label for="question_8">Willing to travel more than 50% of the time?</label><select id="question_8" name="question_8" required>${yesNo}</select>
    <fieldset aria-required="true"><legend>Are you eligible to work in the United Kingdom?</legend>
      <input type="radio" id="r1" name="question_9" value="1"><label for="r1">Yes</label>
      <input type="radio" id="r2" name="question_9" value="0"><label for="r2">No</label></fieldset>
    <input id="question_11" name="question_11" aria-label="Hourly rate expectation (GBP)">
    <input id="question_16" name="question_16">
    <label for="question_12">Why Acme?</label><textarea id="question_12" name="question_12"></textarea>
    <label for="question_13">What are your salary expectations, and why?</label><textarea id="question_13" name="question_13"></textarea>
    <label for="question_14">Notice period</label><input id="question_14" name="question_14">
    <label for="question_15">Expected compensation (EUR)</label><input id="question_15" name="question_15">
    <button type="submit">Submit application</button></form>`);
  const planned = (name, label, value, option_label) => ({ name, label, type: option_label ? 'single_select' : 'short_text', value, ...(option_label ? { option_label } : {}) });
  const plan = {
    ...GH_PLAN,
    fields: [
      planned('question_3', 'LinkedIn Profile', 'https://linkedin.com/in/jane'), // unchanged
      planned('question_4', 'Willing to relocate?', 1, 'Yes'), // unchanged
      planned('question_7', 'When can you start?', 'Immediately'), // now a salary question
      planned('question_8', 'Willing to travel?', 1, 'Yes'), // reworded, not sensitive: still another question
      planned('question_9', 'Do you have a driving licence?', 1, 'Yes'), // radios, now work eligibility
      planned('question_11', 'Preferred office', 'London'), // aria label, now a pay question
      planned('question_16', 'GitHub', 'https://github.com/jane') // no question shown at all: left for the user
    ],
    for_user: [
      { name: 'question_12', label: 'Why Acme?', reason: 'open_ended', draft: 'I like the product.', draft_status: 'generated' },
      { name: 'question_13', label: 'Tell us about a project you are proud of', reason: 'open_ended', draft: 'B-trees.', draft_status: 'generated' },
      { name: 'question_14', label: 'Notice period', reason: 'no_confident_answer' },
      { name: 'question_15', label: 'Earliest start date', reason: 'no_confident_answer' }
    ]
  };
  const memory = [
    { id: 1, question_key: 'notice period', answer: '1 month' },
    { id: 2, question_key: 'earliest start date', answer: 'From March' }
  ];
  const result = await fillPage(page, plan, {}, null, applyMemory(plan, memory, false));
  const value = (id) => page.inputValue(`#${id}`);
  assert.equal(await value('question_3'), 'https://linkedin.com/in/jane');
  assert.equal(await value('question_4'), '1');
  assert.equal(await value('question_12'), 'I like the product.');
  assert.equal(await value('question_14'), '1 month');
  for (const id of ['question_7', 'question_8', 'question_11', 'question_16', 'question_13', 'question_15']) assert.equal(await value(id), '', id);
  assert.equal(await page.isChecked('#r1') || (await page.isChecked('#r2')), false);
  assert.deepEqual(result.review, []); // an answer to another question is not offered either
  assert.deepEqual(result.drafted, ['Why Acme?']);
  assert.deepEqual(result.remembered, [{ label: 'Notice period', similar: false }]);
  assert.deepEqual(result.labels, ['LinkedIn Profile', 'Willing to relocate?', 'Notice period']);
  for (const label of ['Expected salary (USD)', 'Willing to travel more than 50% of the time?', 'Are you eligible to work in the United Kingdom?']) {
    assert.ok(result.required.includes(label), label); // left in Needs you
  }
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a planned answer to an unchanged "eligible to work" question is not typed either (wording beyond "authorized")', async () => {
  const label = 'Are you eligible to work in the country for which you are applying?';
  const page = await open(`<form><label for="question_1">${label}</label>
    <select id="question_1" name="question_1" required><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
    <button type="submit">Submit</button></form>`);
  const result = await fillPage(page, { ...GH_PLAN, fields: [{ name: 'question_1', label, type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] }, {}, null);
  assert.equal(await page.inputValue('#question_1'), '');
  assert.deepEqual(result.review, []);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Follow-up to #170: pay and work-eligibility questions worded without the usual keywords.
const AMOUNT = 'What is your desired annual gross amount (€)?';
const LEGAL_RIGHT = 'Do you have the legal right to take employment in the UK?';
const wordingForm = () => `<form>
  <label for="first_name">First Name</label><input id="first_name" name="first_name">
  <label for="email">Email</label><input id="email" name="email" type="email">
  <label for="question_1">${AMOUNT}</label><input id="question_1" name="question_1" required>
  <label for="question_2">${LEGAL_RIGHT}</label>
  <select id="question_2" name="question_2" required><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
  <label for="question_3">Notice period</label><input id="question_3" name="question_3">
  <button type="submit">Submit application</button></form>`;
const wordingMemory = [
  { id: 1, question_key: normalizeQuestion(AMOUNT), answer: '65000' },
  { id: 2, question_key: normalizeQuestion(LEGAL_RIGHT), answer: 'Yes' },
  { id: 3, question_key: 'notice period', answer: '1 month' }
];
async function assertWordingResult(page, result) {
  assert.equal(await page.inputValue('#question_1'), '');
  assert.equal(await page.inputValue('#question_2'), '');
  assert.equal(await page.inputValue('#question_3'), '1 month'); // safe exact reuse still fills
  assert.equal(await page.inputValue('#first_name'), 'Jane');
  assert.equal(await page.inputValue('#email'), 'jane@example.com');
  assert.deepEqual(result.review, [
    { key: 'name:question_1', value: '65000' },
    { key: 'name:question_2', value: 'Yes' }
  ]);
  assert.deepEqual(result.remembered, [{ label: 'Notice period', similar: false }]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
}

parallelTest('direct reuse (no plan): a gross amount in € and a legal right to take employment are only offered; Notice period and contact fields fill', async () => {
  const page = await open(wordingForm());
  const result = await fillPage(page, null, PROFILE, null, applyMemory(null, wordingMemory, false));
  await assertWordingResult(page, result);
  await page.close();
});

parallelTest('cached-plan reuse: a planned Settings answer and plan-linked saved answers to the same wordings are not typed', async () => {
  const page = await open(wordingForm());
  const plan = {
    ...GH_PLAN,
    fields: [{ name: 'question_2', label: LEGAL_RIGHT, type: 'single_select', value: 1, option_label: 'Yes' }], // a Settings default
    for_user: [
      { name: 'question_1', label: AMOUNT, reason: 'no_confident_answer', memory_id: 1, memory_match: 'exact' },
      { name: 'question_3', label: 'Notice period', reason: 'no_confident_answer', memory_id: 3, memory_match: 'exact' }
    ]
  };
  const result = await fillPage(page, plan, PROFILE, null, applyMemory(plan, wordingMemory, false));
  await assertWordingResult(page, result);
  await page.close();
});

// The page's question is read clipped to 300 characters; a sensitive clause after that must still count.
const PREAMBLE = 'Please read the following carefully before you answer, because your answer is shared with the hiring team, kept with your application and may be checked against documents you provide later in the process. '.repeat(2);

parallelTest('a long question whose pay or right-to-work clause comes after the clipped part: no planned or saved answer is typed', async () => {
  assert.ok(PREAMBLE.length > 300);
  const reworded = `${PREAMBLE}Do you have the right to work in the UK without sponsorship?`;
  const salary = `${PREAMBLE.replace('Please read', 'Kindly read')}What is your expected salary (EUR)?`; // another opening: clipped keys differ
  const page = await open(`<form>
    <label for="question_5">${reworded}</label>
    <select id="question_5" name="question_5" required><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
    <label for="question_6">${salary}</label><input id="question_6" name="question_6" required>
    <label for="question_3">Notice period</label><input id="question_3" name="question_3">
    <button type="submit">Submit application</button></form>`);
  // An old plan: the same field once asked for consent, with the same opening text.
  const plan = { ...GH_PLAN, fields: [{ name: 'question_5', label: `${PREAMBLE}Do you agree to our candidate privacy notice?`, type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] };
  // What the answer panel saved last time: the question as it reads it, clipped.
  const saved = new Map([[normalizeQuestion(salary.slice(0, 300)), '60000'], ['notice period', '1 month']]);
  const result = await fillPage(page, plan, {}, null, saved);
  assert.equal(await page.inputValue('#question_5'), '');
  assert.equal(await page.inputValue('#question_6'), '');
  assert.equal(await page.inputValue('#question_3'), '1 month');
  assert.deepEqual(result.review, [{ key: 'name:question_6', value: '60000' }]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

parallelTest('a long unchanged question with nothing sensitive still takes its planned answer and draft', async () => {
  const essay = `${PREAMBLE}Tell us about a project you are proud of.`;
  const consent = `${PREAMBLE}Do you agree to our candidate privacy notice?`;
  const page = await open(`<form>
    <label for="question_5">${consent}</label>
    <select id="question_5" name="question_5"><option value="">--</option><option value="1">Yes</option><option value="0">No</option></select>
    <label for="question_7">${essay}</label><textarea id="question_7" name="question_7"></textarea>
    <button type="submit">Submit application</button></form>`);
  const plan = {
    ...GH_PLAN,
    fields: [{ name: 'question_5', label: consent, type: 'single_select', value: 1, option_label: 'Yes' }],
    for_user: [{ name: 'question_7', label: essay, reason: 'open_ended', draft: 'B-trees.', draft_status: 'generated' }]
  };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.inputValue('#question_5'), '1');
  assert.equal(await page.inputValue('#question_7'), 'B-trees.');
  assert.deepEqual(result.drafted, [essay]);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

// Last, so every parallelTest above is registered; the serial tests have all finished before this suite starts.
describe('page-isolated fills (two at a time, #186)', { concurrency: 2 }, () => {
  for (const [name, fn] of PARALLEL) it(name, (t) => parallelScope.run(t, fn, t));
});
