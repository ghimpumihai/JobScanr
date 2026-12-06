// fill-fact-answers: which fields may be suggested from the CV or saved to answer memory.
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';

const vite = await createServer({ server: { middlewareMode: true, ws: false }, logLevel: 'error' });
after(() => vite.close());
const { jurisdiction, rememberable } = await vite.ssrLoadModule('/src/lib/remember.ts');
const { openEnded } = await vite.ssrLoadModule('/src/lib/server/remoteApply/fill.ts');

const field = (kind, extra = {}) => ({ key: 'k', label: 'Q', kind, value: '', required: true, ...extra });

test('rememberable: one stated value, never equal-opportunity, files or ticks', () => {
  for (const kind of ['text', 'long', 'select', 'radio', 'search']) assert.equal(rememberable(field(kind)), true, kind);
  for (const kind of ['checkbox', 'checks', 'file']) assert.equal(rememberable(field(kind)), false, kind);
  assert.equal(rememberable(field('select', { eeo: true })), false);
});

test('openEnded: the plan essay question, matched by normalized label', () => {
  const plan = {
    for_user: [
      { name: 'q1', label: 'Why do you want to work here?', reason: 'open_ended' },
      { name: 'q2', label: 'Salary expectations', reason: 'no_confident_answer' }
    ]
  };
  assert.equal(openEnded(plan, 'why do you want to work  here'), true);
  assert.equal(openEnded(plan, 'Salary expectations'), false);
  assert.equal(openEnded(plan, 'Something else'), false);
  assert.equal(openEnded(null, 'Why do you want to work here?'), false);
});

test('jurisdiction: real pay and work-eligibility wordings, hyphens included; ordinary questions are not', () => {
  const sensitive = ['Expected salary (USD)', 'What is your desired compensation?', 'Desired base pay', 'Hourly rate', 'OTE expectations',
    'Remuneration expectations', 'Are you eligible to work in the United Kingdom?', 'Are you legally able to work in Canada?',
    'Do you have the right-to-work in the UK?', 'Are you a U.S. citizen?', 'Do you hold a green card?', 'Will you require H-1B sponsorship?',
    'Work_permit status', 'Employment eligibility', 'Are you legally permitted to work in Germany?', 'Expected wage', 'Currency',
    // follow-up to #170: wordings without the usual keywords, and close paraphrases
    'What is your desired annual gross amount (€)?', 'Expected yearly gross (EUR)', 'Desired monthly net income', 'What figure are you looking for (£)?',
    'Target total package', 'Expected annual amount', 'Expected rate in USD', 'Do you have the legal right to take employment in the UK?',
    'Are you legally entitled to take up employment in Ireland?', 'Do you have the right to take up employment in Germany?',
    'Are you free to take up employment in the EU?', 'Are you eligible for employment in Canada?', 'What is your legal status to work in the US?',
    'Do you have full work rights in Australia?', 'Do you hold settled status or indefinite leave to remain?', 'EU Blue Card holder?',
    'Do you need a residence permit?', 'Do you have permission to work in Japan?', 'Do you have the right to be employed in Sweden?'];
  const ordinary = ['Are you able to work weekends?', 'Payroll experience?', 'LinkedIn Profile', 'Willing to relocate?', 'When could you start?',
    'Notice period', 'Country of residence', 'City', 'Why do you want to work here?', 'Company', 'Do you opt in to SMS?', 'Repayment plans', 'Paypal experience',
    'Years of .NET experience', 'Employment status', 'Which package manager do you prefer?', 'Net promoter score experience', 'Are you free to work weekends?',
    'Have you worked with legal teams?', 'Right-hand drive licence?', 'How did you hear about us?', 'Preferred working hours'];
  for (const label of sensitive) assert.equal(jurisdiction(label), true, label);
  for (const label of ordinary) assert.equal(jurisdiction(label), false, label);
});
