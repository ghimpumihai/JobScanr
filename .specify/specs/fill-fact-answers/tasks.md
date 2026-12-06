# Implementation Tasks: Fill it for me — Fact Answers

**Feature Slug**: `fill-fact-answers`  
**Plan Reference**: [.specify/specs/fill-fact-answers/plan.md](./plan.md)  
**Spec Reference**: [.specify/specs/fill-fact-answers/spec.md](./spec.md)  
**Status**: In Progress  

Each task adds its own tests. AC numbers refer to spec §5.1. After web edits run `npm test` and `npm run check` in
`web/`; after Python or schema edits run `.venv/bin/python -m pytest tests/`. No task makes live Browserbase,
Cloudflare, employer, Groq or database calls except those marked [LIVE] or [DB], which need the owner's go-ahead.

## Phase 0: Branch
- [x] Task 0.1: `remote-fill-answer-panel` is committed and merged to `main` (owner's call: commit, push, PR).
  Then create `feat/fill-fact-answers` from the updated `main`. Copy this spec folder onto it. `npm test` and
  `pytest` pass before any change.

## Phase 1: Contracts and Schema
- [x] Task 1.1: `web/src/lib/remember.ts`: `rememberable(f)` (not EEO; kind text, long, select, radio, search).
  `fill.ts`: `openEnded(plan, label)` (by normalized label). Unit tests: every kind, EEO, an `open_ended` plan
  entry matched with different case and punctuation.
- [x] Task 1.2 (AC6): `db/schema.sql`: `user_answers_insert_own` policy, `GRANT INSERT (user_id, question,
  question_key, answer)`, the `enforce_user_answers_cap()` trigger for the `authenticated` role (advisory lock,
  200 rows, `P0001`). `tests/test_schema_postgres.py`: update the expected privileges; new cases (own insert, other
  user's insert refused, 201st refused, over-length refused, other users' rows invisible). These run only with the
  Postgres integration marker; the default `pytest` run stays green.
- [ ] Task 1.3 [DB]: apply the schema to staging (`.venv/bin/python -m scripts.apply_schema --staging`) and run the
  integration cases against it. Owner's go-ahead first.

## Phase 2: Fill Engine (`web/src/lib/server/remoteApply/fill.ts`)
- [x] Task 2.1 (AC8): `STANDARD` education rules skip `HIGH_SCHOOL`; graduation-year wordings added. Fixture test on
  `lever-1.html` with a full education profile: high-school name and year stay empty, university and intended
  graduation year fill. Update `required-empty.json` only where a field is now filled.
- [x] Task 2.2 (AC8): `locationChoice(labels, location)` and the location rule's combobox path (type the city, pick
  through `locationChoice`). Unit tests: one match, several narrowed to one, several left (London, UK), none,
  "Londonderry" not a match for London. `greenhouse-4.html`: the location rule claims "Location (City)" and takes
  the typeahead path. Synthetic typeahead form: the pick lands and is read back.
- [x] Task 2.3 (AC7, AC9): `fillPage(..., saved?)`: the FR-3 step before the final read-back, through `writeField`;
  remembered fields join `result.remembered` (`similar: false`); `FillResult.profileKeys`. Fixture tests on
  `lever-1.html` and one Ashby fixture: text, select and radio fill from saved answers; an answer that is not an
  option stays empty; an EEO field with a saved answer stays empty; the submit trap stays clean.

## Phase 3: Server
- [x] Task 3.1: `redraft.ts` exports `groq` (optional `{ maxTokens, timeoutMs }`) and `cvText`; `onFormPage` passes
  `plan` to its callback. Existing redraft and answer tests pass unchanged.
- [x] Task 3.2 (AC5): `answerField(..., remember)` and the `remoteAnswer` action's `remember` field: save after a kept
  write (select by key, update or insert, `23505` → update, `P0001` → `full`, over 1 000 chars → `too_long`, other
  errors → `not_saved`). Tests in `remote-apply-actions.test.mjs`: every case in the plan's AC5 row; no answer
  text in any log line.
- [x] Task 3.3 (AC1–AC4): `suggest.ts`: `eligible`, `suggestMessages` (size cap), `parseSuggestions`,
  `suggestAnswers` (refusals, slot map, read on the server, Groq after the browser is released, count-only log).
  The `remoteSuggest` action. Tests in `web/tests/remote-suggest.test.mjs`: the plan's AC1–AC4 rows, including the
  request body contents, the 25-field and 30 000-char caps, 429 and timeout giving `[]`, and no page write.
- [x] Task 3.4: `startSession` passes `saved` to `fillPage` and returns `canSuggest`, `saved` and `profileKeys`. Tests
  in `remote-fill-start.test.mjs`: `canSuggest` false with drafts off, a DOCX CV or no key; starting makes no Groq
  request; a saved answer fills a Lever field without a plan.

## Phase 4: UI
- [x] Task 4.1: `AnswerPanel.svelte`: "Suggest answers from my CV" button (shown and hidden per plan §3.5, "Looking in
  your CV…" while busy, gone after), suggestion note "Suggested from your CV — check it" with "Use this", search
  suggestions placed in the Find box, Remember switch per eligible field (off for long), memory status lines,
  "From your saved answers" note. Svelte autofixer clean.
- [x] Task 4.2: `inbox/fill/+page.svelte`: wires `canSuggest`, `saved`, `profileKeys`, `suggest()` (`remoteSuggest`)
  and `remember` through to the panel; polling held while the suggestion call runs, as for writes.
- [x] Task 4.3: Settings drafted-answers disclosure (spec FR-1.9). `.specify/specs/answer-memory/spec.md`: one
  amendment line under FR3.4 and AC12 pointing to this spec.
- [x] Task 4.4: `npm run check`, `npm run build`; demo mode with a fake provider at 375 px and 1280 px: button,
  suggestion note, Use this, Remember switch, no horizontal scroll, keyboard reachable.

## Phase 5: Verification
- [x] Task 5.1: `cd web && npm test`; `.venv/bin/python -m pytest tests/`; `ruff check .`; `ruff format --check .`;
  `.venv/bin/python -m mypy models.py config.py scrapers/`. Run 2026-12-06 with no network (`unshare -rn`) and
  placeholder env values. `tests/test_schema_postgres.py` (AC6) skipped: no local PostgreSQL 16; left for CI.
- [ ] Task 5.2 [LIVE] (spec §5.2, owner's go-ahead per run, staging, nothing submitted): Stripe and Palantir with the
  owner's CV: Needs you before and after suggestions; right, wrong and skipped suggestions; Groq tokens for the
  call. Answer three questions with Remember on, then fill another posting that asks them and check they fill.

## Phase 6: Stricter reuse (spec FR-5, owner-approved 2026-12-06)
- [x] Task 6.1: `remember.ts` `jurisdiction(label)`; `fill.ts` skips such questions in `plan.fields` (Settings
  defaults, cached plans), plan memory (offered only), profile rules and drafts; `applyMemory` (moved from
  `session.ts`) uses stored links only with drafting on.
- [x] Task 6.2: Chromium tests in `fill-fixtures.test.mjs` (two countries with the same sponsorship wording and an old
  plan; saved answers from another posting; old `similar` links with drafting off and on; "Visa city"), each
  checking the submit trap; dropdown-mechanics tests renamed off right-to-work wording; session tests split by the
  drafting setting. Each new guard was removed once to see its test fail.
- [x] Task 6.3: spec FR-5 and AC10, `answer-memory` FR5 note, Settings texts (right-to-work note, Saved answers, Drafted
  answers).

- [x] Task 6.4 (review of revision 2): plan-backed writes check the question the page shows now (`readAll`) against
  the cached label; wider pay and work-eligibility wording; Chromium tests for stale labels and "eligible to work",
  and a wording unit test. Each new check was removed once to see its test fail.

## Convergence audit (2026-12-06, offline only; not Converged)
- AC1–AC5, AC7–AC11: met by offline tests. AC5's "standard-profile fields" holds by plan §1.4 (the panel never offers
  Remember on them); the server does not re-check, so a hand-made request could save the user's own profile value to
  their own memory.
- AC6: schema text tests only; the four PostgreSQL cases need CI (or a local PostgreSQL 16).
- §5.2 live check: not run (Task 5.2). Task 1.3 (staging schema): not run.
- Spec FR-3.5 conflict: resolved by FR-5 (Phase 6).
- Added in the audit: a fill-time memory test for a search field (AC7) and submit-trap checks on four fill tests (AC9).
