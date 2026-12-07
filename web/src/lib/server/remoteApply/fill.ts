// Fills an employer's form from a fill plan and the user's profile (#129). Never submits; main frame only.
// Clicks only the field being filled, its own options (role=option, the only clicks clickOption checks) and a radio's
// own label.
import type { Locator, Page } from 'playwright-core';
import { DEGREES, PREFER_NOT, type EeoAnswers } from '$lib/eeo';
import { jurisdiction, rememberable, reviewOnly } from '$lib/remember';
// Shared with jobs/apply/base.py, so the pipeline and the fill pick the same equal-opportunity option.
import EEO from '../../../../../jobs/apply/eeo_patterns.json';

export interface PlanField {
  name: string;
  label: string;
  type: string;
  value: string | number | boolean;
  option_label?: string;
}

/** A question left for the user; open-ended ones may carry an LLM draft (#59). */
export interface ForUserField {
  name: string;
  label: string;
  reason: string;
  type?: string;
  draft?: string;
  draft_status?: 'generated' | 'unanswered';
  draft_reason?: string;
  /** Answer memory: the saved question this one is linked to by the pipeline, and how. */
  memory_id?: number;
  memory_match?: 'exact' | 'similar';
  /** The saved answer, set by session.ts at fill time; never stored in the plan. */
  memory_answer?: string;
  /** A dropdown's option labels from the ATS question API (Greenhouse renders them only once opened). */
  options?: string[];
}

export type FieldKind = 'text' | 'long' | 'select' | 'radio' | 'checks' | 'checkbox' | 'search' | 'file';

/** A form field as read back from the page, for the answer panel. Text comes from the employer's page: show it as text. */
export interface FormField {
  /** 'name:<name>', 'id:<id>' or 'label:<question key>': finds the field again on a later request. */
  key: string;
  label: string;
  kind: FieldKind;
  /** select, radio and checks only. */
  options?: string[];
  /** The option label for select and radio, the ticked labels for checks, 'yes' or '' for a checkbox. */
  value: string | string[];
  required: boolean;
  /** Equal-opportunity question: its value is never logged or stored. */
  eeo?: boolean;
  /** The whole question asks about pay or the right to work in words past the clipped `label` (remember.ts). */
  sensitive?: boolean;
}

export interface FillPlan {
  version: number;
  platform: string;
  posting_url: string | null;
  fields: PlanField[];
  for_user: ForUserField[];
}

export interface FillProfile {
  full_name?: string;
  email?: string;
  phone?: string;
  location?: string;
  linkedin?: string;
  github?: string;
  portfolio?: string;
  /** degree is a value from DEGREES in $lib/eeo. */
  education?: { school?: string; degree?: string; field_of_study?: string; graduation_year?: string };
  /** Special-category data (GDPR Art. 9): never logged, never sent to Groq, never listed by value. */
  eeo?: EeoAnswers;
}

export interface Cv {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export interface FillResult {
  planned: number;
  filled: number;
  /** Labels of fields we meant to fill but could not. */
  unfilled: string[];
  /** Labels of questions that got an LLM draft for the user to review (#59). */
  drafted: string[];
  /** Questions filled from the answer memory; similar ones are shown for checking. */
  remembered: { label: string; similar: boolean }[];
  /** Labels of required fields still empty after the fill, whether planned or not (#137). */
  required: string[];
  /** Every field as read back after the fill, for the answer panel; empty when reading the form failed. */
  fields: FormField[];
  cvAttached: boolean;
  /** Labels of the fields filled for the user (planned, saved answers, profile, CV), never drafts; labels only. */
  labels: string[];
  /** Keys of the fields filled from the profile (name, email, links, location, education): never saved as answers. */
  profileKeys: string[];
  /** Saved answers shown to the user to check, never typed: essays, salary and right-to-work questions (reviewOnly). */
  review: { key: string; value: string }[];
}

interface Control {
  index: number;
  tag: string;
  type: string;
  role: string;
  name: string;
  id: string;
  /** Label, placeholder, aria-label, autocomplete, name and id, lower-cased, for matching. */
  text: string;
  /** What a person reads as the field's question: its label (label elements and aria-labelledby), aria-label and
   * placeholder, each trimmed. Checked one by one, so a short label with a short placeholder still counts as short. */
  prompts: string[];
  /** A checkbox's value attribute (a multi-select option id); empty for other controls. */
  value: string;
  /** A select's option labels; empty for other controls. */
  options: string[];
  /** What the control holds now: its value, a select's chosen label, or 'yes' / '' for a checkbox or radio. */
  current: string;
  visible: boolean;
  /** A radio's question: its fieldset's legend, or the fieldset's own label (Ashby). Empty for other controls. */
  group: string;
}

/**
 * Profile values only go into standard contact fields, never into an employer's own questions: not textareas, not
 * Greenhouse question_* or Lever cards[...] fields, and elsewhere only short labels that are not questions
 * (Ashby names its own fields with UUIDs, its Phone and LinkedIn fields included).
 */
function standardField(c: Control): boolean {
  if (c.tag === 'textarea' || /^question_|^cards\[/.test(c.name)) return false;
  return c.prompts.every((p) => p.length <= 32 && !p.includes('?'));
}

const CONTROLS = 'input, textarea, select';

/** Key for matching saved questions; must match normalize_question in jobs/apply/llm_answers.py. */
export function normalizeQuestion(text: string): string {
  const cleaned = text.normalize('NFC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, ' ');
  return Array.from(cleaned.split(/\s+/).filter(Boolean).join(' ')).slice(0, 500).join('').trimEnd();
}

function freeText(c: Control): boolean {
  return c.tag === 'textarea' || (c.tag === 'input' && c.role !== 'combobox' && !['checkbox', 'radio', 'file'].includes(c.type));
}

type StandardKey =
  | 'first_name'
  | 'last_name'
  | 'full_name'
  | 'email'
  | 'phone'
  | 'location'
  | 'linkedin'
  | 'github'
  | 'portfolio'
  | 'school'
  | 'degree'
  | 'field_of_study'
  | 'graduation_year';

// "First and Last Name" (Ashby) is one field for the whole name.
const BOTH_NAMES = /first\s*(and|&|\/)\s*last/;
// "Legal Name (if different than above)" and similar must stay empty.
// "Please share the full name of your major" (Datadog) is not the person's name either.
const OTHER_NAME =
  /company|org|user|preferred|middle|nick|school|reference|legal|different|maiden|former|emergency|name of|major|degree|university|college/;

// "High School Name" and "Year of High School Graduation" (Palantir, Lever) are not the profile's university.
const HIGH_SCHOOL = /\b(high|secondary)[\s_-]*school\b/;
// Education asked in an employer's own words. Only such a question's dropdown takes the profile value (a closed list,
// so the pick is one of its options or nothing); its free-text questions never do. "When do you expect to graduate"
// asks for a date, not a year, so it is not here.
const EDUCATION_QUESTION: Partial<Record<StandardKey, RegExp>> = {
  school: /\bwhich (university|college)\b/,
  graduation_year: /graduation[\s_-]*year|year[\s_-]*of[\s_-]*graduation/
};

// First match wins, and each control is used once, so the more specific rules come first. Word boundaries
// matter: "ethnicity" contains "city" (seen on a real Greenhouse form).
const STANDARD: [StandardKey, (c: Control) => boolean][] = [
  ['full_name', (c) => BOTH_NAMES.test(c.text) && !OTHER_NAME.test(c.text)],
  ['first_name', (c) => !BOTH_NAMES.test(c.text) && /first[\s_-]*name|given[\s_-]*name|given-name/.test(c.text)],
  ['last_name', (c) => !BOTH_NAMES.test(c.text) && /last[\s_-]*name|family[\s_-]*name|surname|family-name/.test(c.text)],
  ['email', (c) => c.type === 'email' || /e-?mail/.test(c.text)],
  ['phone', (c) => c.type === 'tel' || /phone|mobile/.test(c.text)],
  ['linkedin', (c) => /linkedin/.test(c.text)],
  ['github', (c) => /github/.test(c.text)],
  ['portfolio', (c) => /portfolio|personal (web)?site|\bwebsite\b/.test(c.text)],
  // Greenhouse's education block: School, Degree and Discipline typeaheads, and End date year.
  ['school', (c) => !HIGH_SCHOOL.test(c.text) && /\bschools?\b|\buniversit(y|ies)\b/.test(c.text)], // Ashby's has only a "Search schools..." placeholder
  ['degree', (c) => !HIGH_SCHOOL.test(c.text) && /\bdegree\b/.test(c.text)],
  ['field_of_study', (c) => !HIGH_SCHOOL.test(c.text) && /\bdiscipline\b|field[\s_-]*of[\s_-]*study|\bmajor\b/.test(c.text)],
  ['graduation_year', (c) => !HIGH_SCHOOL.test(c.text) && /end[\s_-]*date[\s_-]*year|end-year|graduation[\s_-]*year|year[\s_-]*of[\s_-]*graduation/.test(c.text)],
  ['location', (c) => /\blocation\b|\bcity\b/.test(c.text)],
  ['full_name', (c) => /\bname\b/.test(c.text) && !/first|last/.test(c.text) && !OTHER_NAME.test(c.text)]
];

function standardValues(profile: FillProfile): Record<StandardKey, string | undefined> {
  const parts = (profile.full_name ?? '').trim().split(/\s+/).filter(Boolean);
  return {
    first_name: parts[0],
    last_name: parts.length > 1 ? parts.slice(1).join(' ') : undefined,
    full_name: profile.full_name?.trim() || undefined,
    email: profile.email,
    phone: profile.phone,
    location: profile.location,
    linkedin: profile.linkedin,
    github: profile.github,
    portfolio: profile.portfolio,
    school: profile.education?.school,
    degree: DEGREES.find((d) => d.value === profile.education?.degree)?.label,
    field_of_study: profile.education?.field_of_study,
    graduation_year: profile.education?.graduation_year
  };
}

/**
 * Index of the location option whose city and qualifiers match the profile ("London, United Kingdom"), or -1.
 * A sole city match is sufficient when the option or profile has no qualifiers.
 */
export function locationChoice(labels: string[], location: string): number {
  const [city, ...rest] = location.split(',').map(normalizeQuestion).filter(Boolean);
  if (!city) return -1;
  const starts = labels.flatMap((l, i) => {
    const n = normalizeQuestion(l);
    return n === city || n.startsWith(`${city} `) ? [i] : [];
  });
  if (starts.length === 1 && (!rest.length || normalizeQuestion(labels[starts[0]]) === city)) return starts[0];
  // Qualifiers are checked only after the city, so "Kansas City, Missouri" does not satisfy "Kansas".
  const named = starts.filter((i) => {
    const suffix = normalizeQuestion(labels[i]).slice(city.length).trim();
    return rest.length && rest.every((part) => ` ${suffix} `.includes(` ${part} `));
  });
  return named.length === 1 ? named[0] : -1;
}

/** Other names an ATS list uses for a degree, tried after its label. */
const DEGREE_ALIASES: Record<string, string[]> = { PhD: ['Doctor of Philosophy', 'Doctorate'] };

/**
 * Index of the option that names `wanted`, or -1: the same text (case and punctuation aside), else the one option
 * containing it as whole words ("Bachelor's" in "Bachelor's Degree"). "Other" is picked only when asked for.
 */
export function educationChoice(labels: string[], wanted: string[]): number {
  // Ashby lists "Babeș-Bolyai University / Romania / ubbcluj.ro" on three lines: the name is the first, and its
  // accents may differ from what the user typed ("Babes").
  const fold = (t: string) => normalizeQuestion(t.split('\n')[0].normalize('NFD').replace(/\p{M}/gu, ''));
  for (const w of wanted.map(fold).filter(Boolean)) {
    const exact = labels.findIndex((l) => fold(l) === w);
    if (exact >= 0) return exact;
    const partial = labels.flatMap((l, i) => {
      const n = fold(l);
      return !/^other\b/.test(n) && ` ${n} `.includes(` ${w} `) ? [i] : [];
    });
    if (partial.length === 1) return partial[0];
  }
  return -1;
}

/**
 * Index of the option `wanted` names, or -1: the same text (case, spaces and punctuation aside), else the one option
 * that starts with it as whole words ("Yes" picks "Yes, I am authorized", never "Yesterday"). Never guesses between two,
 * and never prefix-matches a bare number.
 */
export function optionChoice(labels: string[], wanted: string): number {
  const w = normalizeQuestion(wanted);
  if (!w) return -1;
  const norm = labels.map(normalizeQuestion);
  const exact = norm.indexOf(w);
  if (exact >= 0) return exact;
  // Words only: a number is a value, not a label prefix ("3" years is not the "3-5" option).
  if (!/\p{L}/u.test(w)) return -1;
  const prefix = norm.flatMap((l, i) => (l.startsWith(`${w} `) ? [i] : []));
  return prefix.length === 1 ? prefix[0] : -1;
}

// Education fields by name: their own labels vary ("Search schools..." is all Ashby's School box has).
const EDUCATION_LABELS: Partial<Record<StandardKey, string>> = { school: 'School', degree: 'Degree', field_of_study: 'Field of study', graduation_year: 'Graduation year' };
const DECLINE = new RegExp(EEO.decline, 'i');
const EEO_LABELS: Record<string, string> = { gender: 'Gender', hispanic: 'Hispanic or Latino', race: 'Race', veteran: 'Veteran status', disability: 'Disability' };
const NOT_EEO = new RegExp(EEO.not_eeo, 'i');

/** gender, hispanic, race, veteran or disability for an equal-opportunity dropdown, else undefined. */
function eeoCategory(c: Control): string | undefined {
  if (c.tag !== 'select' && c.role !== 'combobox') return undefined; // free text mentioning veterans is not EEO
  const names: Record<string, string> = EEO.names;
  const byName = names[c.name] ?? names[c.id];
  if (byName) return byName;
  return eeoCategoryOf(c.prompts.join(' '));
}

function eeoCategoryOf(label: string): string | undefined {
  if (NOT_EEO.test(label)) return undefined;
  return EEO.labels.find(([, pattern]) => new RegExp(pattern, 'i').test(label))?.[0];
}

/**
 * Index of the option to pick, or -1 to leave it to the user. Mirrors map_eeo_answer in jobs/apply/base.py: no stored
 * answer (or prefer_not) picks the decline option; a stored one picks the one option it matches, never a guess.
 */
export function eeoChoice(category: string, labels: string[], eeo: EeoAnswers = {}): number {
  const answers = eeo as Record<string, string | undefined>;
  let pattern: string | undefined;
  if (category === 'hispanic') {
    const race = answers.race;
    pattern = !race || race === PREFER_NOT ? undefined : EEO.hispanic[race === 'hispanic_latino' ? 'yes' : 'no'];
  } else {
    pattern = (EEO.answers as Record<string, Record<string, string>>)[category]?.[answers[category] ?? ''];
  }
  if (!pattern) return labels.findIndex((l) => DECLINE.test(l));
  const re = new RegExp(pattern, 'i');
  const hits = labels.flatMap((l, i) => (!DECLINE.test(l) && re.test(l) ? [i] : []));
  return hits.length === 1 ? hits[0] : -1;
}

// Each control is tagged once and found again by its tag: dropdowns insert inputs while the form is being filled,
// which shifted positional (nth) lookups onto the wrong fields on a real Greenhouse form (Phone got the city).
const TAG = 'data-jobscanr-control';
const byTag = (page: Page, index: number) => page.locator(`[${TAG}="${index}"]`);

async function listControls(page: Page): Promise<Control[]> {
  return page.locator(CONTROLS).evaluateAll((els, tag) =>
    els.map((el, index) => {
      const e = el as HTMLInputElement;
      e.setAttribute(tag, String(index));
      const labels = Array.from(e.labels ?? []).map((l) => l.textContent ?? '');
      const labelledBy = (e.getAttribute('aria-labelledby') ?? '')
        .split(/\s+/)
        .map((id) => (id ? document.getElementById(id)?.textContent ?? '' : ''));
      const clean = (s: string | null) => (s ?? '').replace(/\s+/g, ' ').replace(/[*✱]/g, '').trim();
      const prompts = [clean([...labels, ...labelledBy].join(' ')), clean(e.getAttribute('aria-label')), clean(e.getAttribute('placeholder'))];
      // Lever's own questions (cards[...]) carry their question in a div, not a label. For matching only, never in
      // prompts: the length and equal-opportunity checks keep reading real labels.
      const card = labels.length ? null : e.closest('.application-question')?.querySelector('.application-label')?.textContent;
      const text = [
        ...labels,
        ...labelledBy,
        card,
        e.getAttribute('placeholder'),
        e.getAttribute('aria-label'),
        e.getAttribute('autocomplete'),
        e.name,
        e.id
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      const style = getComputedStyle(e);
      const rect = e.getBoundingClientRect();
      const fieldset = e.type === 'radio' ? e.closest('fieldset') : null;
      const question =
        fieldset?.querySelector('legend') ??
        Array.from(fieldset?.querySelectorAll('label') ?? []).find((l) => !(l as HTMLLabelElement).control?.matches('input[type=radio], input[type=checkbox]'));
      return {
        index,
        tag: e.tagName.toLowerCase(),
        type: (e.getAttribute('type') ?? '').toLowerCase(),
        role: (e.getAttribute('role') ?? '').toLowerCase(),
        name: e.name ?? '',
        id: e.id ?? '',
        text,
        prompts,
        value: e.type === 'checkbox' ? e.value : '',
        options: e.tagName === 'SELECT' ? Array.from((e as unknown as HTMLSelectElement).options).map((o) => o.label) : [],
        current:
          e.type === 'checkbox' || e.type === 'radio'
            ? (e.checked ? 'yes' : '')
            : e.tagName === 'SELECT'
              ? ((e as unknown as HTMLSelectElement).selectedOptions[0]?.label ?? '')
              : e.type === 'file'
                ? (e.files?.length ? 'yes' : '')
                : e.value,
        // File inputs are usually hidden behind a styled button; they still accept files.
        visible: e.type === 'file' || (style.visibility !== 'hidden' && style.display !== 'none' && rect.width > 0 && rect.height > 0),
        group: clean(question?.textContent ?? null)
      };
    }), TAG
  );
}

const STEP_MS = 2000; // every wait is bounded: Playwright's own default is 30 s, which made each dropdown take 33 s
const ACTION_MS = 10_000; // clicks and typing on a control that is there: each step is a round trip to a remote browser (~2.5 s per click in Browserbase, #137)
const SETTLE_MS = 15_000; // a page that never goes quiet (polling, beacons) is filled after this anyway

/** Refuses to click anything that could submit the form. */
async function clickOption(option: Locator): Promise<void> {
  const unsafe = await option.evaluate(
    (el) => {
      const tag = el.tagName.toLowerCase();
      const type = (el.getAttribute('type') ?? '').toLowerCase();
      return tag === 'button' || type === 'submit' || type === 'image' || el.getAttribute('role') !== 'option';
    },
    undefined,
    { timeout: STEP_MS }
  );
  if (unsafe) throw new Error('refusing to click a control that is not a dropdown option');
  await option.click({ timeout: ACTION_MS });
}

/** The options of the list an open dropdown controls (react-select names it once open), else of the whole page. */
async function optionList(page: Page, el: Locator) {
  const listId = (await el.getAttribute('aria-controls', { timeout: STEP_MS })) ?? (await el.getAttribute('aria-owns', { timeout: STEP_MS }));
  const scope = listId ? page.locator(`[id="${listId.replace(/["\\]/g, '\\$&')}"]`) : page;
  // Only ARIA options: native <option>s of other <select>s also have the option role and would be found first.
  return { scope, options: scope.getByRole('option').and(page.locator('[role="option"]')) };
}

/**
 * Picks the option `choose` names among a dropdown's options, typing `typed` first for search lists (Greenhouse
 * School), or with `typeIfMissing` only when the list opens without such an option. A list that loads after typing is
 * read again until the option shows, for a bounded time. Nothing chosen: the list is closed and the field left empty.
 * `exact` (the answer panel's pick, #200): a native option is selected by its own label, not its position, and a listed
 * one is clicked only while exactly one option has its whole name, in the same case.
 */
async function pickBy(
  page: Page,
  control: Control,
  choose: (labels: string[]) => number,
  typed?: string,
  typeIfMissing = false,
  exact = false
): Promise<boolean> {
  const el = byTag(page, control.index);
  if (control.tag === 'select') {
    try {
      const labels = await el.evaluate((s) => Array.from((s as HTMLSelectElement).options).map((o) => o.label), undefined, { timeout: STEP_MS });
      const index = choose(labels);
      return index >= 0 && (await el.selectOption(exact ? { label: labels[index] } : { index }, { timeout: STEP_MS })).length > 0;
    } catch {
      return false;
    }
  }
  try {
    await el.click({ timeout: ACTION_MS });
    const { scope, options } = await optionList(page, el);
    const texts = async () => (await options.allInnerTexts()).map((t) => t.trim());
    let type = Boolean(typed);
    if (typed && typeIfMissing) {
      // The list renders a moment after the click; type only when it still shows no such option.
      await options.first().waitFor({ state: 'visible', timeout: 1000 }).catch(() => {});
      type = choose(await texts()) < 0;
    }
    if (typed && type) await el.pressSequentially(typed, { timeout: ACTION_MS });
    const deadline = Date.now() + STEP_MS;
    let labels: string[] = [];
    let index = -1;
    for (;;) {
      labels = await texts();
      index = choose(labels);
      if (index >= 0 || Date.now() > deadline) break;
      await page.waitForTimeout(250);
    }
    if (index < 0) throw new Error('no matching option');
    // By its text, not its position: the list may have re-rendered since it was read.
    const name = labels[index].replace(/\s+/g, ' ');
    const byName = scope
      .getByRole('option', exact ? { name, exact: true } : { name: new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i') })
      .and(page.locator('[role="option"]'));
    // Exact: no .first(), so a name now on two options is a strict-mode error and nothing is clicked.
    await clickOption(exact ? byName : byName.first());
    return true;
  } catch {
    // Clear first: clearing reopens a typeahead's menu, which would then cover the next field (#142, live Greenhouse).
    await el.fill('', { timeout: STEP_MS }).catch(() => {});
    await el.press('Escape', { timeout: STEP_MS }).catch(() => {});
    return false;
  }
}

const boolish = (v: string | number | boolean) => typeof v === 'boolean' || v === 'true' || v === 'false';

interface RawField {
  tag: string;
  type: string;
  role: string;
  name: string;
  id: string;
  label: string;
  /** A radio's or checkbox's own label: its option. */
  option: string;
  required: boolean;
  value: string;
  options: string[];
  /** The control's tag from the last listControls. */
  mark: string;
  /** False for a combobox that gives no sign of a choice (no placeholder link): its empty value may be wrong. */
  sure: boolean;
}

const READ_MS = 5000;
const LABEL_MAX = 300;
const OPTION_MAX = 200;
const OPTIONS_MAX = 300;

// How the answer panel shows an option, per widget, so its answer can be matched to the live option exactly (#200).
/** A native option: as readAll reads it (asterisks dropped, spaces collapsed), capped. */
const shownNative = (label: string) => label.replace(/[*✱]/g, '').replace(/\s+/g, ' ').trim().slice(0, OPTION_MAX);
/** A listed (role=option) option: as searchField reads it (spaces collapsed, punctuation kept), capped. */
const shownListed = (text: string) => text.replace(/\s+/g, ' ').trim().slice(0, OPTION_MAX);
/** Index of the one label equal to `wanted`, case and punctuation included; -1 when none or several are. */
function onlyOne(shown: string[], wanted: string): number {
  const i = shown.indexOf(wanted);
  return i >= 0 && shown.indexOf(wanted, i + 1) < 0 ? i : -1;
}

export const isEmpty = (value: string | string[]) => (Array.isArray(value) ? value.length === 0 : value === '');
/** A required field with nothing in it: the answer panel's "Needs you". */
export const needsAnswer = (f: FormField) => f.required && isEmpty(f.value);

/**
 * Every visible field of the form with its label, kind, options and current value, plus the tags (from the last
 * listControls) of its controls. Radios and checkboxes sharing a name are one field. `hints` gives a combobox's options
 * by field name or id (from the fill plan); one without them is a search field. Bounded at READ_MS.
 */
async function readAll(page: Page, hints: Record<string, string[]> = {}): Promise<{ field: FormField; marks: string[]; sure: boolean; question: string }[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const raw = await Promise.race([
    page.locator(CONTROLS).evaluateAll((els, tag) => {
      const text = (s: string | null | undefined) => (s ?? '').replace(/[*✱]/g, '').replace(/\s+/g, ' ').trim();
      const out: RawField[] = [];
      for (const e of els as HTMLInputElement[]) {
        const type = (e.getAttribute('type') ?? '').toLowerCase();
        // aria-hidden: react-select's own stand-in input that carries `required` for the browser.
        if (e.disabled || ['hidden', 'submit', 'button', 'image', 'reset'].includes(type) || e.getAttribute('aria-hidden') === 'true') continue;
        const rect = e.getBoundingClientRect();
        const style = getComputedStyle(e);
        // File inputs are usually hidden behind a styled button; they still take files.
        if (type !== 'file' && (style.visibility === 'hidden' || style.display === 'none' || !rect.width || !rect.height)) continue;
        const box = type === 'checkbox' || type === 'radio';
        const group = box ? e.closest('fieldset') : null;
        const required = e.required || e.getAttribute('aria-required') === 'true' || group?.getAttribute('aria-required') === 'true';
        // Greenhouse names its label twice (for= and aria-labelledby): each element once.
        const named = new Set<Element | null>([
          ...Array.from(e.labels ?? []),
          ...(e.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => (id ? document.getElementById(id) : null))
        ]);
        const own = text([...named].map((l) => l?.textContent ?? '').join(' '));
        const label =
          text(group?.querySelector('legend')?.textContent) ||
          // Lever: the question sits beside its controls; a box's own label is just the option ("Yes").
          text(e.closest('.application-question')?.querySelector('.application-label')?.textContent) ||
          // Ashby: a group's question is the fieldset's label that belongs to no box.
          text(Array.from(group?.querySelectorAll('label') ?? []).find((l) => !(l as HTMLLabelElement).control?.matches('input[type=radio], input[type=checkbox]'))?.textContent) ||
          own ||
          text(e.getAttribute('aria-label')) ||
          text(e.getAttribute('placeholder')) ||
          e.name ||
          e.id;
        const tagName = e.tagName.toLowerCase();
        const options: string[] = [];
        let value: string;
        let sure = true;
        if (box || type === 'file') {
          value = (box ? e.checked : Boolean(e.files?.length)) ? 'yes' : '';
        } else if (tagName === 'select') {
          const select = e as unknown as HTMLSelectElement;
          for (const o of Array.from(select.options)) if (o.value !== '') options.push(text(o.label)); // not "--" / "Select..."
          value = select.value === '' ? '' : text(select.selectedOptions[0]?.label);
        } else if (e.getAttribute('role') === 'combobox') {
          // react-select keeps its input empty once an option is chosen; it points aria-describedby at its placeholder
          // only while nothing is chosen, and shows the choice beside the input.
          const described = (e.getAttribute('aria-describedby') ?? '').split(/\s+/).filter(Boolean);
          const empty = e.value === '' && (!described.length || described.some((id) => id.includes('placeholder') && document.getElementById(id)));
          const shown = e.closest('[class*="control"]')?.querySelector('[class*="singleValue"], [class*="single-value"]')?.textContent;
          value = empty ? '' : text(e.value) || text(shown) || '(chosen)';
          sure = described.length > 0 || e.value !== '';
        } else {
          value = e.value;
        }
        out.push({
          tag: tagName,
          type,
          role: (e.getAttribute('role') ?? '').toLowerCase(),
          name: e.name ?? '',
          id: e.id ?? '',
          label,
          option: box ? own || text(e.getAttribute('aria-label')) || e.value : '',
          required,
          value,
          options,
          mark: e.getAttribute(tag) ?? '',
          sure
        });
      }
      return out;
    }, TAG),
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('reading the form timed out')), READ_MS);
    })
  ]).finally(() => clearTimeout(timer));

  // One entry per field: radios and checkboxes sharing a name are one question.
  const fields: RawField[][] = [];
  const groups = new Map<string, RawField[]>();
  for (const r of raw) {
    const box = r.type === 'radio' || r.type === 'checkbox';
    const existing = box && r.name ? groups.get(r.name) : undefined;
    if (existing) existing.push(r);
    else {
      const members = [r];
      if (box && r.name) groups.set(r.name, members);
      fields.push(members);
    }
  }
  const singleNames = new Map<string, number>();
  for (const [r] of fields) if (r.name) singleNames.set(r.name, (singleNames.get(r.name) ?? 0) + 1);
  const names: Record<string, string> = EEO.names;
  const cap = (o: string[]) => o.slice(0, OPTIONS_MAX).map((t) => t.slice(0, OPTION_MAX));

  return fields.map((members) => {
    const [r] = members;
    const label = r.label.slice(0, LABEL_MAX);
    const hint = hints[r.name] ?? hints[r.id];
    let kind: FieldKind;
    let options: string[] | undefined;
    let value: string | string[] = r.value;
    if (r.type === 'radio') {
      kind = 'radio';
      options = cap(members.map((m) => m.option));
      value = members.find((m) => m.value)?.option ?? '';
    } else if (r.type === 'checkbox' && members.length > 1) {
      kind = 'checks';
      options = cap(members.map((m) => m.option));
      value = members.filter((m) => m.value).map((m) => m.option);
    } else if (r.type === 'checkbox') kind = 'checkbox';
    else if (r.type === 'file') kind = 'file';
    else if (r.tag === 'textarea') kind = 'long';
    else if (r.tag === 'select') {
      kind = 'select';
      options = cap(r.options);
    } else if (r.role === 'combobox') {
      kind = hint?.length ? 'select' : 'search';
      if (hint?.length) options = cap(hint);
    } else kind = 'text';
    const key = r.name && singleNames.get(r.name) === 1 ? `name:${r.name}` : r.id ? `id:${r.id}` : `label:${normalizeQuestion(label)}`;
    const eeo = ['select', 'search', 'radio'].includes(kind) && Boolean(names[r.name] ?? names[r.id] ?? eeoCategoryOf(label));
    // A clause past the clip ("…, and your expected salary?") still makes the question one the user answers.
    const sensitive = r.label.length > LABEL_MAX && jurisdiction(r.label);
    const field: FormField = { key, label, kind, value, required: members.some((m) => m.required), ...(options ? { options } : {}), ...(eeo ? { eeo } : {}), ...(sensitive ? { sensitive } : {}) };
    return { field, marks: members.map((m) => m.mark), sure: members.every((m) => m.sure), question: r.label };
  });
}

/** Every visible field of the form, for the answer panel (see readAll). */
export async function readFields(page: Page, hints: Record<string, string[]> = {}): Promise<FormField[]> {
  return (await readAll(page, hints)).map((e) => e.field);
}

/** Thrown before a write when the page is no longer where fillPage started: nothing more is typed or uploaded. */
export class LeftFormError extends Error {
  name = 'LeftFormError';
}
// The origin each page was at when fillPage started; the caller checked it is the ATS form host.
const homes = new WeakMap<Page, string>();
function stayHome(page: Page) {
  const home = homes.get(page);
  if (home !== undefined && new URL(page.url()).origin !== home) throw new LeftFormError();
}

/** Ticks the radio of `control`'s group whose label `optionChoice` picks, by clicking its own label. */
async function pickRadio(page: Page, control: Control, label: string): Promise<boolean> {
  if (!control.name) return false;
  const radios = page.locator(`input[type=radio][name="${control.name.replace(/["\\]/g, '\\$&')}"]`);
  const labels = await radios.evaluateAll((els) =>
    els.map((e) => ((e as HTMLInputElement).labels?.[0]?.textContent ?? e.getAttribute('aria-label') ?? (e as HTMLInputElement).value).replace(/\s+/g, ' ').trim())
  );
  const index = optionChoice(labels, label);
  if (index < 0) return false;
  return clickRadio(page, radios.nth(index));
}

/** Clicks a radio by its label (Ashby styles the input itself away, so clicking it directly can miss); true once ticked. */
async function clickRadio(page: Page, radio: Locator): Promise<boolean> {
  const id = await radio.getAttribute('id', { timeout: STEP_MS });
  const label = id ? page.locator(`label[for="${id.replace(/["\\]/g, '\\$&')}"]`) : null;
  const target = label && (await label.count()) > 0 ? label.first() : radio;
  await target.click({ timeout: ACTION_MS });
  return radio.isChecked({ timeout: STEP_MS });
}

async function setValue(
  page: Page,
  control: Control,
  field: { value: string | number | boolean; option_label?: string; labelOnly?: boolean }
): Promise<boolean> {
  stayHome(page); // outside the try below, so a page that navigated away ends the fill instead of being skipped
  const el = byTag(page, control.index);
  const label = field.option_label ?? String(field.value);
  try {
    if (control.tag === 'select') {
      // Try the visible label first (ignoring case), then the API value; saved answers match labels only.
      const labels = await el.evaluate((s) => Array.from((s as HTMLSelectElement).options).map((o) => o.label), undefined, { timeout: STEP_MS });
      const shown = labels[optionChoice(labels, label)] ?? label;
      const picked = await el
        .selectOption({ label: shown }, { timeout: STEP_MS })
        .catch(() => (field.labelOnly ? [] : el.selectOption(String(field.value), { timeout: STEP_MS })));
      return picked.length > 0;
    }
    if (control.type === 'checkbox') {
      // A multi-select answer names one box of a group by its value: tick that box, never untick another (#137).
      if (!boolish(field.value) && control.value !== String(field.value)) return false;
      await el.setChecked(boolish(field.value) ? field.value === true || field.value === 'true' : true, { timeout: ACTION_MS });
      return true;
    }
    if (control.type === 'radio') return await pickRadio(page, control, label);
    if (control.role === 'combobox') return await pickBy(page, control, (labels) => optionChoice(labels, label), label, true);
    await el.fill(label, { timeout: ACTION_MS });
    return true;
  } catch {
    return false;
  }
}

export async function fillPage(
  page: Page,
  plan: FillPlan | null,
  profile: FillProfile,
  cv: Cv | null,
  /** The user's saved answers by question key (normalizeQuestion), for questions the plan does not link. */
  saved: Map<string, string> = new Map()
): Promise<FillResult> {
  // A script on the form can navigate while we wait or type; every write below first checks the page is still here.
  homes.set(page, new URL(page.url()).origin);
  // Greenhouse renders its inputs on the server: they exist before its scripts arrive, and until then dropdowns
  // cannot open and typed values and the CV never reach the form's own state (#137, a slow remote browser).
  await page.waitForLoadState('networkidle', { timeout: SETTLE_MS }).catch(() => {});
  const shown = async () => (await listControls(page)).filter((c) => c.visible && c.type !== 'hidden' && c.type !== 'submit');
  let controls = await shown();
  const used = new Set<number>();
  const result: FillResult = { planned: 0, filled: 0, unfilled: [], drafted: [], remembered: [], required: [], fields: [], cvAttached: false, labels: [], profileKeys: [], review: [] };
  const typed: { control: Control; value: string }[] = [];
  // Every field reported filled, by control, so the read-back at the end can take back any the form did not keep.
  const claims: { index: number; label: string; drafted?: boolean }[] = [];
  const claim = (index: number, label: string, drafted = false) => {
    result.filled += 1;
    (drafted ? result.drafted : result.labels).push(label);
    claims.push({ index, label, drafted });
  };

  // CV first: Lever and Greenhouse read an uploaded CV and reset fields from it, which cleared a name typed before
  // the upload (live trial, Lever in Browserbase). Let that finish before typing.
  if (cv) {
    const files = controls.filter((c) => c.type === 'file');
    const target = files.find((c) => /resume|\bcv\b|curriculum/.test(c.text)) ?? (files.length === 1 ? files[0] : undefined);
    result.planned += 1;
    if (target) {
      stayHome(page);
      try {
        await byTag(page, target.index).setInputFiles(cv, { timeout: 5000 });
        result.cvAttached = true;
        result.filled += 1;
        result.labels.push('CV'); // not the form's label: Lever's wraps its whole upload widget, status text included
        await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
      } catch {
        result.unfilled.push('CV');
      }
    } else {
      result.unfilled.push('CV');
    }
    // Reading the CV can re-render the form with new elements; tag and list them again.
    controls = await shown();
  }

  // A plan can be older than the form: the same field name may now ask something else. Every plan-backed answer
  // (planned value, draft, saved answer) goes in only while the question the page shows now, read as the panel reads
  // it (legends, Lever and Ashby groups, aria labels), is the one it was planned for. A field whose question cannot
  // be read is left for the user.
  const shownNow = plan ? await readAll(page, planHints(plan)).catch(() => []) : [];
  // The whole question, not the panel's clipped label: a changed or sensitive ending counts too.
  const asked = (control: Control) => shownNow.find((e) => e.marks.includes(String(control.index)))?.question ?? '';
  const sameQuestion = (cached: string, control: Control) => {
    const now = normalizeQuestion(asked(control));
    return now !== '' && now === normalizeQuestion(cached);
  };
  const sensitive = (cached: string, control?: Control) => jurisdiction(cached) || (control !== undefined && jurisdiction(asked(control)));

  // Planned answers (Greenhouse) by field name or id, before the standard matcher can claim the control.
  for (const field of plan?.fields ?? []) {
    const control = controls.find(
      (c) =>
        !used.has(c.index) &&
        (c.name === field.name || c.id === field.name) &&
        (c.type !== 'checkbox' || boolish(field.value) || c.value === String(field.value))
    );
    // Salary and right-to-work answers depend on the job's country and currency, so a Settings default planned for
    // one (plans made before this rule included) is neither typed nor offered; nor is an answer to a question the
    // page no longer asks. A saved answer to the very same question is offered to check below.
    if (sensitive(field.label, control) || (control && !sameQuestion(field.label, control))) continue;
    result.planned += 1;
    if (control && (await setValue(page, control, field))) {
      used.add(control.index);
      if (control.type === 'radio') for (const c of controls) if (c.type === 'radio' && c.name === control.name) used.add(c.index);
      claim(control.index, field.label);
    } else {
      result.unfilled.push(field.label);
    }
  }

  // LLM drafts (#59) go only into their own question's free-text field, never a select or checkbox; the user
  // reviews and edits them before clicking Submit.
  for (const q of plan?.for_user ?? []) {
    if (q.draft_status !== 'generated' || !q.draft) continue;
    const control = controls.find((c) => !used.has(c.index) && (c.name === q.name || c.id === q.name) && freeText(c));
    if (sensitive(q.label, control) || (control && !sameQuestion(q.label, control))) continue; // the drafter skips these too
    result.planned += 1;
    if (control && (await setValue(page, control, { value: q.draft }))) {
      used.add(control.index);
      claim(control.index, q.label, true);
    } else {
      result.unfilled.push(q.label);
    }
  }

  // Saved answers (answer memory) go only into their own question's field: text, or a dropdown or radio group when
  // the answer is one of its options. Never a checkbox or file. The user reviews them before clicking Submit.
  // Salary and right-to-work ones are only offered to check, with the saved answers by question text below.
  const offered = new Map<string, string>();
  for (const q of plan?.for_user ?? []) {
    if (!q.memory_answer) continue;
    const control = controls.find(
      (c) =>
        !used.has(c.index) && (c.name === q.name || c.id === q.name) && (freeText(c) || c.tag === 'select' || c.role === 'combobox' || c.type === 'radio')
    );
    if (control && !sameQuestion(q.label, control)) continue; // another question now: neither typed nor offered
    if (sensitive(q.label, control)) {
      offered.set(normalizeQuestion(q.label), q.memory_answer);
      continue;
    }
    result.planned += 1;
    if (control && (await setValue(page, control, { value: q.memory_answer, option_label: q.memory_answer, labelOnly: true }))) {
      used.add(control.index);
      if (control.type === 'radio') for (const c of controls) if (c.type === 'radio' && c.name === control.name) used.add(c.index);
      claim(control.index, q.label);
      result.remembered.push({ label: q.label, similar: q.memory_match === 'similar' });
    } else {
      result.unfilled.push(q.label);
    }
  }

  // Equal-opportunity dropdowns (#142), before the standard matcher can claim them. Only labels are reported.
  for (const control of controls) {
    const category = used.has(control.index) ? undefined : eeoCategory(control);
    if (!category) continue;
    used.add(control.index);
    result.planned += 1;
    // By category: a Lever label wraps its select, so the control's own label text lists every option.
    const label = EEO_LABELS[category] ?? category;
    if (await pickBy(page, control, (labels) => eeoChoice(category, labels, profile.eeo))) {
      claim(control.index, label);
    } else {
      result.unfilled.push(label);
    }
  }

  // Equal-opportunity radio groups (Ashby), one question per group: the same choice as a dropdown, by option label.
  const radioGroups = new Map<string, Control[]>();
  for (const c of controls) {
    if (c.type !== 'radio' || !c.group || used.has(c.index)) continue;
    const key = c.name || c.group;
    radioGroups.set(key, [...(radioGroups.get(key) ?? []), c]);
  }
  for (const radios of radioGroups.values()) {
    const category = eeoCategoryOf(radios[0].group);
    if (!category) continue;
    for (const r of radios) used.add(r.index);
    result.planned += 1;
    const label = EEO_LABELS[category] ?? category;
    const pick = radios[eeoChoice(category, radios.map((r) => r.prompts[0]), profile.eeo)];
    stayHome(page);
    const ok = pick ? await clickRadio(page, byTag(page, pick.index)).catch(() => false) : false;
    if (ok) {
      claim(pick.index, label);
    } else {
      result.unfilled.push(label);
    }
  }

  const values = standardValues(profile);
  const done = new Set<StandardKey>(); // full_name has two rules; fill it once
  const fromProfile = new Set<string>(); // control tags
  for (const [key, matches] of STANDARD) {
    const value = values[key];
    if (!value || done.has(key)) continue;
    // Never a radio or checkbox: on Ashby an option such as "Primary school or below" would pass for the School field.
    const question = EDUCATION_QUESTION[key];
    const control = controls.find(
      (c) =>
        !used.has(c.index) &&
        !['file', 'radio', 'checkbox'].includes(c.type) &&
        !jurisdiction(c.text) && // "Visa city" is not where the user lives
        (standardField(c) || (Boolean(question?.test(c.text)) && (c.role === 'combobox' || c.tag === 'select'))) &&
        matches(c)
    );
    if (!control) continue;
    result.planned += 1;
    used.add(control.index);
    done.add(key);
    const dropdown = control.role === 'combobox' || control.tag === 'select';
    // Education lists (Greenhouse's own) take the best option or none; School and Discipline search as you type.
    const ok =
      dropdown && ['school', 'degree', 'field_of_study', 'graduation_year'].includes(key)
        ? await pickBy(page, control, (labels) => educationChoice(labels, [value, ...(DEGREE_ALIASES[value] ?? [])]), key === 'degree' ? undefined : value)
        : dropdown && key === 'location'
          ? // A location lookup (Greenhouse's "Location (City)") finds nothing for "London, UK": search the city.
            await pickBy(page, control, (labels) => locationChoice(labels, value), value.split(',')[0].trim())
          : await setValue(page, control, { value });
    // Greenhouse's typeaheads repeat their label in a placeholder ("Degree Degree"): report it once.
    const label = EDUCATION_LABELS[key] ?? (control.prompts.find(Boolean) || key).replace(/^(.+) \1$/, '$1');
    if (ok) {
      claim(control.index, label);
      fromProfile.add(String(control.index));
      if (!dropdown) typed.push({ control, value });
    } else {
      result.unfilled.push(label);
    }
  }

  // A late CV read can still clear typed fields; check once and type them again.
  await page.waitForTimeout(1000);
  for (const t of typed) {
    const el = byTag(page, t.control.index);
    if ((await el.inputValue({ timeout: STEP_MS }).catch(() => t.value)) !== '') continue;
    await setValue(page, t.control, { value: t.value });
  }

  // Saved answers by the same question text, on every platform (Lever and Ashby have no plan), into fields still
  // empty. Through writeField's loose match (an answer saved in another case or wording still finds its option, unlike
  // the panel's exact pick): a dropdown or radio takes one of its own options or nothing, and every write is read back.
  // Never equal-opportunity, files or ticks (rememberable), never the plan's essay questions. Essays, salary and
  // right-to-work questions get the saved answer offered in the panel instead: the currency or country may differ.
  const memory = new Map([...saved, ...offered]);
  if (memory.size) {
    const hints = planHints(plan);
    const tried = new Set([...result.labels, ...result.unfilled].map(normalizeQuestion));
    for (const f of await readFields(page, hints).catch(() => [])) {
      const key = normalizeQuestion(f.label);
      const answer = memory.get(key);
      if (!answer || tried.has(key) || !isEmpty(f.value) || !rememberable(f) || openEnded(plan, f.label)) continue;
      tried.add(key);
      const choice = f.kind === 'select' || f.kind === 'radio' ? f.options?.[optionChoice(f.options ?? [], answer)] : answer;
      if (reviewOnly(f) || offered.has(key)) {
        if (choice !== undefined) result.review.push({ key: f.key, value: choice });
        continue;
      }
      result.planned += 1;
      const back = choice === undefined ? null : await writeAnswer(page, f.key, choice, hints, f.kind === 'search' ? answer : undefined, true);
      if (back && !isEmpty(back.value)) {
        result.filled += 1;
        result.labels.push(f.label);
        result.remembered.push({ label: f.label, similar: false });
      } else {
        result.unfilled.push(f.label);
      }
    }
  }

  // Read back: a field reported filled that the form did not keep (a dropdown that reset, a value cleared) is the
  // user's to answer after all.
  const read = await readAll(page, planHints(plan)).catch(() => []);
  for (const c of claims) {
    const entry = read.find((e) => e.marks.includes(String(c.index)));
    if (!entry || !isEmpty(entry.field.value)) continue;
    if (!entry.sure) {
      entry.field.value = '(chosen)'; // a combobox with no sign of its choice: trust the click that chose it
      continue;
    }
    result.filled -= 1;
    result.unfilled.push(c.label);
    const list = c.drafted ? result.drafted : result.labels;
    list.splice(list.indexOf(c.label), 1);
  }
  result.fields = read.map((e) => e.field);
  result.profileKeys = read.filter((e) => e.marks.some((m) => fromProfile.has(m))).map((e) => e.field.key);
  result.required = result.fields.filter(needsAnswer).map((f) => f.label);
  return result;
}

/**
 * Puts the user's current saved answers on the plan's questions (`memory_answer`, set only here, never stored) and
 * returns every saved answer by question key, for the questions the plan does not list. With drafting off only the
 * same question text counts: a link the pipeline stored (Groq's "similar" ones included) is not used, even to offer.
 */
export function applyMemory(plan: FillPlan | null, memory: { id: number; question_key: string; answer: string | null }[], draftsOn: boolean): Map<string, string> {
  const answered = memory.filter((m) => typeof m.answer === 'string' && m.answer.trim());
  const byId = new Map(answered.map((m) => [m.id, m.answer as string]));
  const byKey = new Map(answered.map((m) => [m.question_key, m.answer as string]));
  for (const q of plan?.for_user ?? []) {
    delete q.memory_answer;
    if (q.reason !== 'no_confident_answer') continue;
    const linked = draftsOn && q.memory_id != null ? byId.get(q.memory_id) : undefined;
    if (!linked) q.memory_match = 'exact';
    const answer = linked ?? byKey.get(normalizeQuestion(q.label));
    if (answer) q.memory_answer = answer;
  }
  return byKey;
}

/** True for the plan's essay questions (drafts own them): never suggested or saved to answer memory. */
export function openEnded(plan: FillPlan | null, label: string): boolean {
  const key = normalizeQuestion(label);
  return (plan?.for_user ?? []).some((q) => q.reason === 'open_ended' && normalizeQuestion(q.label) === key);
}

/** Option labels the fill plan knows for its questions, by field name (Greenhouse comboboxes show theirs only when opened). */
export function planHints(plan: FillPlan | null): Record<string, string[]> {
  return Object.fromEntries((plan?.for_user ?? []).flatMap((q) => (q.options?.length ? [[q.name, q.options]] : [])));
}

/**
 * Types `text` into the free-text field of the question named `name` (a redraft, #142), then returns the form's fields
 * as read back (empty if reading failed), or null when the field is not on the page.
 */
export async function typeAnswer(page: Page, name: string, text: string, hints: Record<string, string[]> = {}): Promise<FormField[] | null> {
  const control = (await listControls(page)).find((c) => (c.name === name || c.id === name) && freeText(c));
  if (!control || !(await setValue(page, control, { value: text }))) return null;
  return readFields(page, hints).catch(() => []);
}

/** The one field `key` names now, with freshly tagged controls; null when it is gone or two fields share the key. */
async function findField(page: Page, key: string, hints: Record<string, string[]>) {
  const controls = await listControls(page);
  const matches = (await readAll(page, hints)).filter((e) => e.field.key === key);
  if (matches.length !== 1) return null;
  const members = matches[0].marks.map((m) => controls.find((c) => String(c.index) === m));
  return members.every(Boolean) ? { ...matches[0], members: members as Control[] } : null;
}

/**
 * Writes the user's answer from the answer panel into the field `key` names, then returns the field as read back, or
 * null when the field is gone, the key is ambiguous, or the value is not one this field takes (a dropdown or radio
 * value must be one of its options; files never). The only clicks are on the field itself, its own options
 * (`role=option`, checked by clickOption) and a radio's own label. The caller checked the page is on the
 * form host; a page that navigates away mid-write throws LeftFormError before the next write.
 * A dropdown or search answer is an option as the panel showed it (#200): only the one live option shown exactly so,
 * case and punctuation included, is chosen; none or several, and nothing is selected or clicked.
 */
export async function writeField(
  page: Page,
  key: string,
  value: string | string[],
  hints: Record<string, string[]> = {},
  /** For a search field: what the user searched for, typed again to bring the chosen option back (Greenhouse's
   * location lookup returns nothing for an option's full text); empty: the list as it opens. */
  query?: string
): Promise<FormField | null> {
  return writeAnswer(page, key, value, hints, query, false);
}

/** writeField; `loose` (fillPage's saved answers only) picks a dropdown or search option by optionChoice, as before #200. */
async function writeAnswer(
  page: Page,
  key: string,
  value: string | string[],
  hints: Record<string, string[]>,
  query: string | undefined,
  loose: boolean
): Promise<FormField | null> {
  homes.set(page, new URL(page.url()).origin);
  const found = await findField(page, key, hints);
  if (!found) return null;
  const { field, members } = found;
  const [first] = members;
  const one = typeof value === 'string' ? value : null;
  const offered = (v: string) => (field.options ?? []).includes(v);
  let ok: boolean;
  switch (field.kind) {
    case 'text':
    case 'long':
      if (one === null) return null;
      ok = await setValue(page, first, { value: one });
      break;
    case 'select': {
      if (one === null || !offered(one)) return null;
      if (loose) {
        ok = await setValue(page, first, { value: one, option_label: one, labelOnly: true });
        break;
      }
      stayHome(page);
      // A native select, or a combobox with the plan's options (typed only when its list opens without the answer).
      const native = first.tag === 'select';
      ok = await pickBy(page, first, (labels) => onlyOne(labels.map(native ? shownNative : shownListed), one), native ? undefined : one, true, true);
      break;
    }
    case 'search': {
      if (!one?.trim()) return null;
      stayHome(page);
      const choose = loose ? (labels: string[]) => optionChoice(labels, one) : (labels: string[]) => onlyOne(labels.map(shownListed), one);
      ok = await pickBy(page, first, choose, query === undefined ? one : query.trim() || undefined, false, !loose);
      break;
    }
    case 'radio': {
      if (one === null || !offered(one)) return null;
      stayHome(page);
      ok = await clickRadio(page, byTag(page, members[field.options!.indexOf(one)].index)).catch(() => false);
      break;
    }
    case 'checkbox':
      if (one !== 'yes' && one !== '') return null;
      stayHome(page);
      ok = await byTag(page, first.index).setChecked(one === 'yes', { timeout: ACTION_MS }).then(() => true, () => false);
      break;
    case 'checks': {
      if (!Array.isArray(value) || !value.length || !value.every(offered)) return null;
      ok = true;
      for (const [i, option] of field.options!.entries()) {
        // Only the boxes that change: each is a round trip to the remote browser (33 languages took 36 s on Lever).
        if ((field.value as string[]).includes(option) === value.includes(option)) continue;
        stayHome(page);
        ok = (await byTag(page, members[i].index).setChecked(value.includes(option), { timeout: ACTION_MS }).then(() => true, () => false)) && ok;
      }
      break;
    }
    default:
      return null; // files: only the CV, at the start
  }
  const after = (await readAll(page, hints).catch(() => [])).find((e) => e.field.key === key);
  if (!after) return { ...field, value: Array.isArray(field.value) ? [] : '' };
  // A combobox with no sign of its choice reads empty; trust the click that chose it.
  if (ok && !after.sure && isEmpty(after.field.value) && one) after.field.value = one;
  return after.field;
}

/**
 * Types `text` into the search field `key` names (nothing for empty text: the list as it opens) and returns the options
 * the form then shows (capped), closing the list and clearing the field again; null when the field is gone or is not a
 * search field.
 */
export async function searchField(page: Page, key: string, text: string, hints: Record<string, string[]> = {}): Promise<string[] | null> {
  homes.set(page, new URL(page.url()).origin);
  const found = await findField(page, key, hints);
  if (!found || found.field.kind !== 'search') return null;
  const el = byTag(page, found.members[0].index);
  stayHome(page);
  try {
    await el.click({ timeout: ACTION_MS });
    const { options } = await optionList(page, el);
    if (text) await el.pressSequentially(text, { timeout: ACTION_MS });
    await options.first().waitFor({ state: 'visible', timeout: STEP_MS }).catch(() => {});
    return (await options.allInnerTexts()).map(shownListed).filter(Boolean).slice(0, OPTIONS_MAX);
  } catch {
    return [];
  } finally {
    // Clear first: clearing reopens a typeahead's menu, which Escape then closes (#142).
    await el.fill('', { timeout: STEP_MS }).catch(() => {});
    await el.press('Escape', { timeout: STEP_MS }).catch(() => {});
  }
}
