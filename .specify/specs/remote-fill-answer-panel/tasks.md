# Implementation Tasks: Fill it for me — Answer Panel and Phone Support

**Feature Slug**: `remote-fill-answer-panel`  
**Plan Reference**: [.specify/specs/remote-fill-answer-panel/plan.md](./plan.md)  
**Spec Reference**: [.specify/specs/remote-fill-answer-panel/spec.md](./spec.md)  
**Status**: Converged (2026-12-05); Task 5.3's own-account pilot open  

Each task adds its own tests. AC numbers refer to spec §5.1. After web edits run `npm test` and `npm run check` in
`web/`; after Python edits run `.venv/bin/python -m pytest tests/`. No task runs live Browserbase, Cloudflare,
employer, Groq or database calls except Task 5.3, which needs the owner's go-ahead. Work happens on a new branch from
`main` (`feat/remote-fill-answer-panel`).

## Phase 1: Data Contracts
- [x] Task 1.1: `jobs/apply/fill_plan.py`: `build_plan` adds `options` (labels) to `no_confident_answer` entries with
  options. Tests in `tests/test_fill_plan.py`: a select question carries its labels, a text question has none.
- [x] Task 1.2: Capture the current `requiredEmpty` output for every saved fixture in `web/tests/fixtures/apply/`
  (and the synthetic forms in `fill-fixtures.test.mjs`) as expected lists in that test file, before anything in
  `fill.ts` changes. Test passes against today's code.
- [x] Task 1.3: `fill.ts` types: `FieldKind`, `FormField`, `ForUserField.options`, `Control.options` and
  `Control.current` read in `listControls`. No behaviour change; existing tests pass.

## Phase 2: Fill Engine (`web/src/lib/server/remoteApply/fill.ts`)
- [x] Task 2.1 (AC5): `optionChoice(labels, wanted)`: exact (case, spaces, punctuation aside), else one unique
  whole-word prefix, else -1. Unit tests: exact, prefix, ambiguous prefix, "Yes" vs "Yes, I am authorized" vs
  "Yesterday", empty input.
- [x] Task 2.2 (AC5): `setValue` fills radio groups through `optionChoice` (clicking the chosen radio's own label, as
  EEO radios do); `pickOption` and the select path choose through `optionChoice`. Fixture tests: planned radio
  group fills, prefix option fills, two candidates fill nothing; submit trap stays clean.
- [x] Task 2.3 (AC1): `readFields(page, hints)`: kinds, keys, options (≤ 300, ≤ 200 chars), current values, required,
  `eeo`, labels (≤ 300 chars) using `requiredEmpty`'s labelling rules; bounded at 5 s. Test: required-and-empty over
  every fixture equals Task 1.2's lists; kinds and keys on a synthetic form with each kind; hints turn a combobox
  into `select`, none leaves it `search`.
- [x] Task 2.4 (AC6): `fillPage` ends with `readFields`; `FillResult.required` → `FillResult.fields`; claimed-filled
  fields that read back empty move to `unfilled`. Delete `requiredEmpty`; `typeAnswer` returns `FormField[]`.
  Fixture test: a select that resets its value on change is reported unfilled. Update `session.ts`/`redraft.ts`
  callers and their tests in the same task.
- [x] Task 2.5 (AC2, AC3, AC4): `writeField(page, key, value)` and `searchField(page, key, text)`: re-resolve the key,
  refuse ambiguous or missing keys, kind mismatch, values not among current options, file fields; `stayHome`
  before each write; return the field read back. Fixture tests for text, long, select, radio, checks, checkbox,
  search (with a local list that filters as you type), every refusal, and the submit trap over all of them.

**Phase 2 notes (2026-12-05):**
- `optionChoice` prefix-matches only answers with letters: a saved "3" (years) matched the "3-5" option, caught by the
  existing answer-memory test. Numbers match exactly or not at all.
- `FillResult.required` is kept, now derived from `fields` (`needsAnswer`), so callers and tests that read it are
  unchanged; `fields` is added beside it.
- A combobox that gives no sign of its choice (no `aria-describedby` placeholder link, empty input) reads as empty
  even after a pick. The read-back trusts the click for those and shows "(chosen)", instead of taking the fill back;
  react-select (Greenhouse) does give the sign, so its dropdowns are verified.
- `readFields` also takes an Ashby fieldset's own question label for radio groups without a legend; the 17 saved forms
  give the same required-empty lists as before (`fixtures/apply/required-empty.json`).
- `FillResult.fields` carries equal-opportunity values for the owner's panel, flagged `eeo`; everything else in the
  result still never contains them (test). `fill-spike.mjs` leaves `fields` out of its results file.
- `pickOption` was folded into `pickBy` (`typeIfMissing`); EEO radios and planned radios share `clickRadio`.

## Phase 3: Server Session & Actions
- [x] Task 3.1 (AC7): `provider.ts` `create(size?)`: Browserbase sends `browserSettings.viewport` only with a size.
  Test in `remote-providers.test.mjs`.
- [x] Task 3.2 (AC7): `startSession(..., size?)`: clamp (360–1600 × 560–1200, integers only), `create(size)`,
  `page.setViewportSize(size)` before `goto`; result adds `fields`; `leftForUser` keeps labels with no field;
  metrics from the read-back. `remoteStart` reads `vw`/`vh`. Tests: clamped, missing, non-numeric; fields returned.
- [x] Task 3.3 (AC8): `checkSession` counts the file input first and reads page text only when it is 0. Test with a
  fake page: no text read while the form is present; Greenhouse URL confirmation still recorded.
- [x] Task 3.4: Move the session lookup out of `redraft.ts` into `openSession(sb, authUserId, sessionId)` in
  `session.ts`; redraft uses it. Existing redraft tests pass unchanged.
- [x] Task 3.5 (AC2, AC3): `answerField(...)` and the `remoteAnswer` action: input limits (key ≤ 600, text ≤ 5 000,
  lists ≤ 300), `openSession`, per-session serialisation (in-memory, `shortcut:` comment), `onFormHost`,
  `writeField`/`searchField`, disconnect in `finally`, value never logged. Tests: wrong owner, ended, unsigned, off
  form host, oversize, unknown key → 409, two writes run one after the other, demo user refused.

**Phase 3 notes (2026-12-05):**
- A value the field does not take (not one of its options) gets the same 409 as a field that changed ("JobScanr could
  not put that answer in. Answer it in the form."), not the plan's 400: `writeField` returns null for both, and the
  panel's next step is the same. Oversize input is still a 400 before anything is opened.
- `openSession` checks the row only (owner, open, age, signature); each caller still looks up the provider connection
  itself, so redraft keeps its order (checks and caps before any provider call).
- Start also returns `similar` (labels filled from a saved answer to a similar question), since `leftForUser` no longer
  lists questions the panel shows.

## Phase 4: UI
- [x] Task 4.1 (AC9): `web/src/lib/components/AnswerPanel.svelte`: Needs you / Filled for you groups, a native control
  per kind, `search` as type-then-pick, file fields as notes, per-field status (`role="status"`), Redraft cards as a
  snippet; text only for employer labels and options. Svelte autofixer clean.
- [x] Task 4.2 (AC8, AC9): `inbox/fill/+page.svelte`: sends the view size with `remoteStart`; renders the panel;
  phone steps `answer` / `review` (iframe only in `review`); removes the phone refusal; polling every 5 s, paused
  while hidden and during writes; demo mode shows the panel with sample fields and local echo. `app.css`: panel rail
  width, full-screen review on phone (`100dvh`).
- [x] Task 4.3 (AC9): `npm run check`, `npm run build`; demo mode at 375 px and 1280 px: no horizontal scroll,
  keyboard through every field kind, Review and submit, Back to answers. Record findings here.

**Phase 4 notes (2026-12-05):**
- The panel uses native `<select>`, radios and checkboxes, not `Select.svelte`: answers are written on change, long
  option lists (countries) need type-to-find, and a phone's own picker handles them best. Svelte autofixer: no issues
  (one suggestion to use `SvelteSet` for a local, non-reactive temporary; not applied).
- Drafted answers are fields in "Needs you" (editable in the panel) instead of being kept out of it: on a phone the
  live view cannot be typed into, so the draft text has to be visible and editable here. The draft card below keeps
  Redraft. Saved answers to similar questions are listed under "Needs you" too.
- The fill page hides the phone tab bar, like an open role does, so the review step gets the screen.
- Checked in demo mode (local dev server, no outside requests), 375 × 812 and 1280 × 800: no horizontal scroll; Tab
  reaches every field kind in order; Space ticks a box and writes it; search, pick, select and radio each show
  "In the form."; Review and submit moves focus to "Back to answers", and Back moves it to the panel (found in the
  check: focus fell to the page body once the pressed button disappeared). Screenshots in
  `.specify/specs/remote-fill-answer-panel/screens/`.
- Not checked: a real live view at a phone width (needs Task 5.3).

## Phase 5: Verification
- [x] Task 5.1: `cd web && npm test`; `.venv/bin/python -m pytest tests/`; `ruff check .`; `ruff format --check .`;
  `.venv/bin/python -m mypy models.py config.py scrapers/`.
- [x] Task 5.2: Spike `tasks.md`: one line under Task 7.4 pointing to this spec.
- [ ] Task 5.3 [LIVE] (spec §5.2, owner's go-ahead per run, staging): one Greenhouse, one Lever, one Ashby posting,
  laptop and phone; record Needs you before/after, missed fields, time to Submit, Browserbase viewport accepted,
  tap-to-Submit on the phone. Nothing submitted unless the owner chooses to apply.

### Task 5.3 notes: fill-only part (2026-12-05, owner's go-ahead)
Run by a one-off script, `web/scripts/panel-live-check.mjs`, deleted after the checks. Setup:
- the spike's fake person and dummy CV;
- Browserbase at 390×700;
- no database access, no Groq;
- nothing submitted (no submit control clicked, `blockedSubmit` false on every page).

Results are in `web/.spike-results/panel-*` (git-ignored).

**Run 1:**
- Browserbase accepted the 390 viewport on every form; the page saw `innerWidth` 390.
- Fill times:
  - Greenhouse, Stripe: 34 s, 30 fields, 13 of them search fields because the old plans hold no options;
  - Lever, Palantir: 35 s, 32 fields;
  - Ashby, Abound: 7 s, 6 fields.
- No field the fill reported filled read back empty.
- Every panel write was kept, except the Greenhouse location search pick.
- The Lever checkbox-list write took 36 s, because all 33 boxes were set again.
- The tap was skipped: there was no text input near the top.

**Fixes after run 1:**
- a search pick types the user's query again, not the option's full text;
- a checkbox list touches only the boxes that change;
- Find with an empty box lists the options.

**Run 2** (same postings), all writes kept:
- Greenhouse:
  - location search: 7 s;
  - empty-box listing: 10 options in 6 s;
  - pick: 11 s, read back "London, England, United Kingdom".
- Lever:
  - checkbox list: 3.9 s (was 36 s);
  - radio: 7.7 s;
  - other writes: 2–4 s.
- Live view at 375 px with touch (local headless viewer):
  - the 390-wide remote form is drawn at about 1:1;
  - a tap on the first text input left an INPUT focused on Lever and Ashby. This is weak evidence, since an earlier write may have left an input focused;
  - Greenhouse: skipped, because the point was not on an input.
- A cookie banner covers the bottom quarter of a fresh remote browser on Lever. The user dismisses it; we do not click it.

**Still open (owner's pilot):**
- laptop and a real phone, on the owner's account;
- Needs you before/after;
- time to Submit;
- tap-to-Submit on the phone.

**Run 3** (items 1–3, headless phone emulation, same postings):
- **Tap (Lever, Ashby):** with focus first cleared (`BODY`), a tap in the 375 px live view focused the target input.
- **Typing (Lever, Ashby):** keyboard input arrived exactly.
- **Greenhouse:** tap skipped; the point was not on the input.
- **Submit at 390×700:** fully in the window on all three forms. Its size on the phone screen:

  | Form | Size |
  |---|---|
  | Greenhouse | 314×38 |
  | Lever | 205×39 |
  | Ashby | 337×50 |

**Run 4** (item 4, Android emulator: Medium Phone, API 37, Chrome):
- Setup:
  - our dev server pointed at **staging**;
  - throwaway test account with the fake person and a dummy CV;
  - Stripe Greenhouse application 97 in To Apply.
- **Found and fixed:** the Inbox hid "Or let JobScanr fill the form" on phones (`desktop-only`). Phase 4 had removed the phone refusal only from the fill page.
- **Works on the phone:**
  - consent sheet;
  - fill: 8 planned, 7 filled;
  - Needs you showed 14 fields;
  - Android's keyboard in the panel;
  - location Find "Lon" listed 10 options, and the pick was kept ("In the form.");
  - typed long answer kept (2 of 14);
  - Review step shows the live view at phone width;
  - a tap in the live view focuses the remote field.
- **Broken on the phone:**
  - (a) A tap on a field in the live view opens no on-screen keyboard. Key events do pass through, so a hardware keyboard works.
  - (b) A touch drag does not scroll the remote form, so a long form's Submit cannot be reached.
  - (c) A downward drag in the live view triggers Chrome's pull-to-refresh. The reload ends the session; the restart then lost the race to the old page's end and showed "A fill session is already open".

**Fixes after run 4 (owner chose A, 2026-12-05):**
- Pull-to-refresh is off on the fill page: `overscroll-behavior-y: none` on `html:has(.fillpane)`.
- The phone Review step has Up, Down and Go to Submit:
  - the new `remoteScroll` action calls `scrollSession` and `fill.scrollForm`;
  - it runs on the session's page through the shared `onFormPage`, the same owner, form-host and serialisation checks as `remoteAnswer`;
  - Up and Down move half a screen;
  - Submit is brought about 120 px under the top, or as far as the page goes, and is never clicked.
- The hint now reads "Check the form, then tap its Submit. Change answers in Back to answers."
- The role header is hidden in the phone Review step.
- The phone's remote window is now the live view's own size:
  - width is `innerWidth - 34`;
  - height is `innerHeight - 255 - 36`, where 255 px is the bars above the iframe (measured) and 36 px is the provider's address bar;
  - the iframe height is `calc(100dvh - 255px)`;
  - `viewSize` bounds are now 320–1600 × 400–1200.

**Run 5** (emulator, staging, new session):
- A downward drag at the top no longer reloads the page.
- Down scrolled the form.
- Go to Submit showed "Submit application" on the phone screen under the last questions; not tapped.
- The whole remote window fits the screen at 1:1.

**Still open:**
- **No on-screen keyboard in the live view.** The panel holds every field, so answers are changed there.
- **Leaving the fill page and coming back within seconds:** the new start can lose the race to the old page's end request and show "A fill session is already open". "Try again" after the consent token has expired then asks to agree in the Inbox again.
- **iPhone and Safari:** not tested.

**Cleanup (2026-12-05, owner's go-ahead):**
- Staging test login deleted; its users row, application 97, fill plan and fill sessions went with it (cascade).
- Its CV file deleted.
- The Stripe posting and company were there before and stay.
- One-off scripts deleted.
- Results stay in `web/.spike-results/panel-*` (git-ignored).

**Owner's desktop test (2026-12-06):** "looks the same, still can't apply, laggy when I scroll". Two causes found and fixed:
- **The live view was cut at 520 px tall.** Phase 4 put `.browser` inside the `.liveside` column, where its
  `flex: 999 1 520px` basis became a height. The bottom of the remote window, where Submit lands, was never visible.
  Fix: `.liveside > .browser { flex: none; }`. Measured at 2000×1089: 909 px, was 520. The phone view fits (783 of 790).
- **Sessions ran in Browserbase's default region, Oregon.** Every scroll, frame and write crossed from Romania to the US.
  Fix: `region: 'eu-central-1'` (Frankfurt) in `sessions.create`.
  Not verified live: whether the plan accepts the region, and how much the lag drops.

**Scroll buttons removed (2026-12-06, owner's request):**
- Removed: Up, Down and Go to Submit; `remoteScroll`, `scrollSession`, `fill.scrollForm`, `deps.scroll`, and their tests.
- The phone review bars are now 199 px, measured (was 255). The iframe is `calc(100dvh - 199px)` and the remote window
  height is `innerHeight - 199 - 36`.
- Known limit: a phone cannot scroll the remote form, because the live view takes no touch scrolling.
