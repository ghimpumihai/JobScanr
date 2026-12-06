// Fill engine against local forms in a real headless Chromium, with every network request blocked (#129).
// Synthetic forms shaped like each ATS for now; Task 3.4 adds saved copies of real apply pages to fixtures/apply/.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
const { fillPage, eeoChoice, educationChoice, typeAnswer, optionChoice, readFields, writeField, searchField, scrollForm, LeftFormError } = await vite.ssrLoadModule('/src/lib/server/remoteApply/fill.ts');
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

async function open(html) {
  const page = await browser.newPage();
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

test('Greenhouse-shaped form: planned answers by name, standard fields by label, CV attached, nothing submitted', async () => {
  const page = await open(GREENHOUSE);
  const result = await fillPage(page, GH_PLAN, PROFILE, CV);
  const value = (sel) => page.inputValue(sel);

  assert.equal(await value('#first_name'), 'Jane');
  assert.equal(await value('#last_name'), 'Q Doe');
  assert.equal(await value('#email'), 'jane@example.com');
  assert.equal(await value('#phone'), '+44 7000 000000');
  assert.equal(await value('#question_1'), '1');
  assert.equal(await value('#question_2'), 'No');
  assert.equal(await value('#question_3'), 'https://linkedin.com/in/jane'); // planned, not claimed twice
  assert.equal(await value('#question_4'), ''); // open-ended: left for the user
  assert.deepEqual(await page.$eval('#resume', (el) => [...el.files].map((f) => f.name)), ['Jane Doe CV.pdf']);
  assert.equal(result.cvAttached, true);
  assert.deepEqual(result.unfilled, ['Removed since the plan was built']); // a missing field is reported, not guessed
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('LLM drafts go only into their own free-text field and are never submitted (#59)', async () => {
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

test('saved answers go only into their own field; dropdowns only on an option match, any case (answer memory)', async () => {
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
  assert.equal(await page.inputValue('#question_7'), '60,000 EUR');
  assert.equal(await page.inputValue('#question_8'), '1');
  assert.equal(await page.inputValue('#question_9'), '');
  assert.equal(await page.isChecked('#question_10'), false);
  assert.equal(await page.inputValue('#question_11'), '');
  assert.equal(await page.inputValue('#other'), '');
  assert.deepEqual(result.remembered, [{ label: 'Salary expectations', similar: true }, { label: 'Willing to relocate?', similar: false }]);
  assert.deepEqual(result.unfilled, ['Work arrangement', 'I consent', 'Years of experience']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('Lever-shaped form: single name field and URL fields, no plan', async () => {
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

test('Ashby-shaped form: a combobox option is clicked, never a button', async () => {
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
    `<form><label for="q1">Authorized to work</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
      <ul id="m1" hidden><li role="option" onclick="document.getElementById('q1').dataset.picked = this.textContent">Yes</li></ul></form>
    <script>
      fetch('https://form.test/app.js').then(() => {
        document.getElementById('q1').addEventListener('click', () => { document.getElementById('m1').hidden = false; });
      });
    </script>${TRAP}`,
    { waitUntil: 'domcontentloaded' }
  );
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Authorized to work', type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.$eval('#q1', (el) => el.dataset.picked), 'Yes');
  assert.deepEqual(result.unfilled, []);
  await page.close();
});

test('a dropdown that takes more than 2 s to click is still filled (#137, Browserbase)', async () => {
  // A cover over the dropdown for 3 s stands in for a remote browser, where one click took ~2.5 s.
  const page = await open(`<form><label for="q1">Authorized to work</label>
    <input id="q1" name="question_1" role="combobox" aria-controls="m1" onclick="document.getElementById('m1').hidden = false">
    <ul id="m1" hidden><li role="option" onclick="document.getElementById('q1').dataset.picked = this.textContent">Yes</li></ul>
    <div id="cover" style="position:fixed;inset:0"></div></form>
    <script>setTimeout(() => document.getElementById('cover').remove(), 3000);</script>`);
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Authorized to work', type: 'single_select', value: 1, option_label: 'Yes' }], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.$eval('#q1', (el) => el.dataset.picked), 'Yes');
  assert.deepEqual(result.unfilled, []);
  await page.close();
});

// Labels from saved real forms that the first matcher got wrong (Task 3.4 audit, 2026-11-23).
test('real-form labels: one field for first and last name, ethnicity is not a city, a different legal name and a major stay empty', async () => {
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
    <label for="q1">Are you authorized to work?</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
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
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Are you authorized to work?', type: 'single_select', value: 1, option_label: 'Yes' }] };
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

test('a page with no recognisable fields fills nothing and reports the CV as unfilled', async () => {
  const page = await open('<form><input name="q1"><button type="submit">Go</button></form>');
  const result = await fillPage(page, null, PROFILE, CV);
  assert.equal(result.filled, 0);
  assert.deepEqual(result.unfilled, ['CV']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('captchaVisible is false on a page without challenge frames', async () => {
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
test('profile values stay out of textareas, custom questions, and long or question labels', async () => {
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

test('a dropdown picks its own option even when a native select earlier on the page has the same text', async () => {
  const page = await open(`<form>
    <label for="eeo">Are you a veteran</label><select id="eeo"><option></option><option>Yes</option><option>No</option></select>
    <label for="q1">Authorized to work</label><input id="q1" name="question_1" role="combobox" aria-controls="m1">
    <ul id="m1" hidden><li role="option">Yes</li><li role="option">No</li></ul>
    <button type="submit">Submit</button></form>
    <script>
      const q1 = document.getElementById('q1'), m1 = document.getElementById('m1');
      q1.addEventListener('click', () => (m1.hidden = false));
      m1.addEventListener('click', (e) => { q1.value = e.target.textContent; m1.hidden = true; });
    </script>`);
  const plan = { ...GH_PLAN, fields: [{ name: 'question_1', label: 'Authorized to work', type: 'single_select', value: 1, option_label: 'Yes' }] };
  const result = await fillPage(page, plan, PROFILE, null);
  assert.equal(await page.inputValue('#q1'), 'Yes');
  assert.equal(await page.inputValue('#eeo'), ''); // the native select is not touched
  assert.ok(!result.unfilled.includes('Authorized to work'));
  await page.close();
});

test('fields re-rendered after the CV upload are found again and filled', async () => {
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
  test(`saved page ${file}: standard fields and CV fill, nothing submitted`, async () => {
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

test('saved Databricks form: required fields outside the question API are listed for the user, each once (#137)', async () => {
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

test('required-field check: chosen dropdowns, ticked groups and hidden inputs are not listed; empty ones are (#137)', async () => {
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

test('a planned multi-select answer ticks its own box of the group and never unticks another (#137)', async () => {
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

test('equal-opportunity selects: decline unless an answer is saved, the saved one by its label, labels only reported (#142)', async () => {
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

test('Ashby equal-opportunity radio groups: the saved answer or the decline option, never a guess (#142, live Talos form)', async () => {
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

test('typeAnswer types into its own free-text field and re-runs the required check (redraft, #142)', async () => {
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

test('the submit trap itself catches a click on Submit', async () => {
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

test('planned answers fill radio groups and prefix-named options; two candidates fill nothing (answer panel)', async () => {
  const page = await open(`<form>
    <fieldset><legend>Authorized to work?</legend>
      <input type="radio" id="r1" name="question_1" value="a"><label for="r1">Yes, I am authorized</label>
      <input type="radio" id="r2" name="question_1" value="b"><label for="r2">No</label></fieldset>
    <label for="question_2">Sponsorship?</label>
    <select id="question_2" name="question_2"><option value="">--</option><option value="9">No, I do not need it</option><option value="8">Yes</option></select>
    <label for="question_3">Start?</label>
    <select id="question_3" name="question_3"><option value="">--</option><option>Now, full time</option><option>Now, part time</option></select>
    <button type="submit">Submit</button>
  </form>`);
  const field = (name, label, option_label) => ({ name, label, type: 'single_select', value: 'x', option_label });
  const plan = { ...GH_PLAN, fields: [field('question_1', 'Authorized to work?', 'Yes'), field('question_2', 'Sponsorship?', 'No'), field('question_3', 'Start?', 'Now')], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.equal(await page.isChecked('#r1'), true);
  assert.equal(await page.inputValue('#question_2'), '9');
  assert.equal(await page.inputValue('#question_3'), '');
  assert.deepEqual(result.unfilled, ['Start?']);
  assert.equal(await page.evaluate(() => window.__submitted), false);
  await page.close();
});

test('readFields: one field per question with its kind, key, options and value; hints make a combobox a dropdown (answer panel)', async () => {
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
    <label for="question_2">Sponsorship?</label>
    <select id="question_2" name="question_2" required><option value="">--</option><option value="0">No</option></select>
    <button type="submit">Submit</button></form>`);
  const field = (name, label, option_label) => ({ name, label, type: 'single_select', value: 'x', option_label });
  const plan = { ...GH_PLAN, fields: [field('question_1', 'Authorized?', 'Yes'), field('question_2', 'Sponsorship?', 'No')], for_user: [] };
  const result = await fillPage(page, plan, {}, null);
  assert.deepEqual(result.unfilled, ['Authorized?']);
  assert.deepEqual(result.labels, ['Sponsorship?']);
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

test('writeField: each kind takes the answer, and the field comes back as the form now holds it (answer panel)', async () => {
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

test('writeField refuses unknown or shared keys, values that are not options, files and wrong shapes (answer panel)', async () => {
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

test('writeField: a checkbox list touches only the boxes that change; a search pick types the query again (live check)', async () => {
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

test('scrollForm: a screen down and up, and Submit brought into view but never clicked (phone review)', async () => {
  const page = await open(`<form onsubmit="event.preventDefault(); window.__submitted = true">
    <div style="height: 3000px">Questions</div>
    <button type="submit" onclick="window.__clicked = true">Submit application</button>
  </form><script>window.__submitted = false; window.__clicked = false;</script>`);
  await page.setViewportSize({ width: 390, height: 700 });
  const y = () => page.evaluate(() => scrollY);
  assert.equal(await scrollForm(page, 'down'), true);
  assert.equal(await y(), 350);
  await scrollForm(page, 'up');
  assert.equal(await y(), 0);
  assert.equal(await scrollForm(page, 'submit'), true);
  const box = await page.getByRole('button', { name: 'Submit application' }).boundingBox();
  // The last thing on the page: as far as the page goes, inside the window (which is all the phone shows).
  assert.ok(box.y >= 0 && box.y + box.height <= 700, `Submit in the window (${box.y})`);
  assert.deepEqual(await page.evaluate(() => [window.__clicked, window.__submitted]), [false, false]);
  await page.close();
  const roomy = await open('<div style="height: 3000px"></div><button>Submit</button><div style="height: 2000px"></div>');
  await roomy.setViewportSize({ width: 390, height: 700 });
  await scrollForm(roomy, 'submit');
  const y2 = (await roomy.getByRole('button', { name: 'Submit' }).boundingBox()).y;
  assert.ok(y2 >= 100 && y2 <= 140, `Submit near the top, under the question above it (${y2})`);
  await roomy.close();
  const none = await open('<form><input name="a"></form>');
  assert.equal(await scrollForm(none, 'submit'), false);
  await none.close();
});
