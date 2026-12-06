# Technical Implementation Plan: Fill it for me — Fact Answers

**Feature Slug**: `fill-fact-answers`  
**Spec Reference**: [.specify/specs/fill-fact-answers/spec.md](./spec.md)  
**Status**: Approved (2026-12-06)  

---

## 1. Architectural Strategy & Design Trade-offs

### 1.1 Approach
Everything is in the web app (`web/`), on top of the answer panel's code (`remote-fill-answer-panel`). No Python
change, no new dependency. One schema change (user inserts into `user_answers`).

1. **Suggestions (part A): one new server function, `suggestAnswers`, in a new `suggest.ts`.** It follows
   `redraft.ts` step by step and reuses its pieces: the Groq call (`groq`), CV text (`cvText`), the per-session
   counter pattern and the "reserve the slot before any await" rule. Flow:
   1. load the user; refuse (no Groq call) without drafts on, a CV or `GROQ_API_KEY`;
   2. reserve the session's one suggestion in an in-memory map (as redraft's counters);
   3. read the form's fields **on the server** with `readFields` through `onFormPage` (same owner, open-session,
      form-host and one-at-a-time checks as `remoteAnswer`), then release the browser and the write queue;
   4. keep the eligible fields (needs an answer; kind text, long, select, radio, search; not EEO; not a plan
      `open_ended` question), first 25;
   5. download the CV, extract its text, build the prompt, call Groq (25 s timeout, no retry);
   6. parse and validate the reply against the fields read in step 3; return `{ key, value }` pairs.
   Fields are read on the server, never taken from the page: what goes to Groq is decided by the server, so an
   EEO field can never be sent, whatever the page posts.
2. **The panel shows suggestions without writing them.** `AnswerPanel.svelte` already keeps unsent input in
   `edits` and shows `edits[key] ?? value`. A suggestion goes into `edits` plus a `suggested` map; a "Use this"
   button calls the existing `put(f, value)`. Changing the control writes the new value through the same `put`.
   Nothing new on the write path.
3. **Remember (part B) rides on the existing write.** `put` sends `remember=1`; `answerField` saves after the write
   only when the form kept the value and the field read back is eligible (not EEO, kind text, long, select, radio,
   search; not a plan `open_ended` question). Save = select by `question_key`, then update the answer or insert a
   row. The database allows a user to insert their own rows (new policy and column grant) and caps them at 200 for
   the `authenticated` role (trigger, as `remote_apply_daily_cap`).
4. **Saved answers at fill time (FR-3): one step at the end of `fillPage`**, before its read-back. `session.ts`
   already loads the user's `user_answers`; it passes them as `saved: Map<question_key, answer>`. `fillPage` reads
   the fields once, and for each empty eligible field whose `normalizeQuestion(label)` has a saved answer, calls
   the panel's own `writeField` (select/radio: the option `optionChoice` picks; search: typed and picked). Filled
   ones join `result.remembered` (`similar: false`).
5. **Rule fixes (part C) in `STANDARD`** (`fill.ts`): a high-school guard on the education rules, more
   graduation-year wordings, and the location rule on a combobox picks by a new `locationChoice` with the city
   typed, not the whole profile location.

### 1.2 Alternatives considered
| Option | Why not |
|---|---|
| Page sends the fields to suggest (labels, options) | The page is not trusted; the server would have to re-check EEO and kinds anyway. Reading on the server costs one connection (~1–3 s) and is the trust boundary. |
| Groq call inside `onFormPage` | Holds the session's write queue for up to 25 s, so the user's own panel writes wait. Read fields, release, then call Groq. |
| Groq JSON mode (`response_format`) | Not verified for the default model (`openai/gpt-oss-120b`) on Groq; the prompt asks for JSON and the reply is parsed leniently (first `{` to last `}`), and anything unreadable gives no suggestions. |
| One-per-session flag in `remote_apply_sessions` | The user can update that table's status columns; a new column would need a grant review. The in-memory map matches redraft's shortcut and survives a page reload (not a server restart). |
| PostgREST upsert for saving | `ON CONFLICT DO UPDATE` writes every posted column, and users may update only `answer` and `updated_at`. Select, then update or insert; a `23505` from a parallel insert falls back to update. |
| Groq matching of rephrased questions at fill time | Out of scope (spec §2.2); exact text only. |
| Testing the location typeahead on `greenhouse-4.html` | Saved fixtures have no scripts, so the typeahead never shows options offline. The fixture proves the rule claims "Location (City)" and takes the typeahead path; the pick is tested on the synthetic "list that filters as you type" form the panel's tests already use, plus unit tests of `locationChoice`. |

### 1.3 Minimising new code
- `groq` and `cvText` are exported from `redraft.ts`, not copied. `groq` gains an optional `{ maxTokens, timeoutMs }`
  (suggestions need more room for up to 25 answers; proposed 2 000 tokens) and keeps its defaults for Redraft.
- `onFormPage`'s callback also receives the plan, so `suggestAnswers` and `answerField` find `open_ended` questions
  without a second query.
- FR-3 reuses `writeField` (refusals, read-back, submit-trap guarantees) instead of a third fill path.
- Shortcut kept and commented: the suggestion map lives in one server's memory (as `redraft.ts`'s counters).

### 1.4 Decisions inside the spec's words (for approval)
- **FR-3 search fields** pick through `optionChoice` (exact, else one whole-word prefix), the matcher every other
  path uses, not "label equals the answer" only. Saved search answers are option labels from the panel, so they
  match exactly; the prefix step only matters for answers typed in Settings.
- **FR-3 "not a standard profile field"** holds by construction: the panel never offers Remember on profile fields,
  and fill-time memory only touches fields still empty after the profile step. No extra exclusion code.
- **FR-4.4 location**: options that start with the city (whole words); several → keep those containing every other
  part of the profile location ("London, United Kingdom" keeps "London, England, United Kingdom"); one left → pick
  it, else none. A profile location written "London, UK" stays for the user (no country aliases).

---

## 2. Component Boundaries & Critical Files

### 2.1 New
- `web/src/lib/remember.ts`: `rememberable(f)` (see 2.2).
- `web/src/lib/server/remoteApply/suggest.ts`: `suggestAnswers(sb, authUserId, sessionId)`, `suggestMessages(...)`,
  `parseSuggestions(reply, fields)`, `eligible(fields, plan)`, `suggestDeps` (swapped in tests), limits
  (`MAX_FIELDS = 25`, `MAX_REQUEST = 30_000`, `TIMEOUT_MS = 25_000`, `TEXT_MAX = 200`, `LONG_MAX = 500`).
- `web/tests/remote-suggest.test.mjs`: suggestion tests (fake Supabase, fake provider/page, fake `fetch`).

### 2.2 Modified
- `web/src/lib/server/remoteApply/redraft.ts`: export `groq` (with optional `{ maxTokens, timeoutMs }`) and `cvText`.
- `web/src/lib/server/remoteApply/session.ts`:
  - `onFormPage` passes `plan` to its callback;
  - `answerField(..., remember?: boolean)` saves to memory after a kept write; returns `memory?: MemoryResult`;
  - `startSession` passes `saved` to `fillPage`, and returns `canSuggest` (drafts on, PDF CV name, key set) and
    `saved` (labels filled from exact saved answers).
- `web/src/lib/server/remoteApply/fill.ts`:
  - `STANDARD`: high-school guard; graduation-year wordings; location on a combobox through `locationChoice`;
  - `locationChoice(labels, location)` (exported, unit-tested);
  - `fillPage(page, plan, profile, cv, saved?)`: FR-3 step before the final read-back;
  - `FillResult.profileKeys`: keys of the fields filled from profile standard values (read-back marks of the
    `STANDARD` claims), so the panel can hide Remember on them;
  - `openEnded(plan, label)`: true for a plan `open_ended` question (by normalized label).
- `web/src/lib/remember.ts` (new, client-safe: SvelteKit refuses `$lib/server` imports in components):
  `rememberable(f: FormField)`: not EEO, kind text, long, select, radio or search. Used by the panel, and on the
  server by `answerField` and `suggest.ts` together with `openEnded`.
- `web/src/routes/(app)/inbox/+page.server.ts`: `remoteSuggest` action; `remoteAnswer` reads `remember`.
- `web/src/routes/(app)/inbox/fill/+page.svelte`: passes `canSuggest`, `saved`, a `suggest()` caller and `remember`
  through to the panel.
- `web/src/lib/components/AnswerPanel.svelte`: the button, suggestion notes and "Use this", the Remember switch per
  eligible field, the memory status line, the "From your saved answers" note.
- `web/src/routes/(app)/settings/+page.svelte`: drafted-answers disclosure (FR-1.9).
- `db/schema.sql`: `user_answers_insert_own` policy; `GRANT INSERT (user_id, question, question_key, answer)`;
  `enforce_user_answers_cap()` trigger for the `authenticated` role.
- `tests/test_schema_postgres.py`: the expected privileges list gains the `user_answers` INSERT column grant; a new
  case for the insert policy and the cap (runs only with the Postgres integration marker, as today).
- `web/tests/remote-apply-actions.test.mjs`, `web/tests/fill-fixtures.test.mjs`, `web/tests/remote-fill-start.test.mjs`:
  new cases (section 4).
- `.specify/specs/answer-memory/spec.md`: one amendment line under FR3.4 / AC12 pointing to this spec.

---

## 3. Data Flow & Interfaces

### 3.1 Suggestions
```ts
// suggest.ts
export type Suggestion = { key: string; value: string };
export async function suggestAnswers(sb, authUserId: string, sessionId: number): Promise<{ suggestions: Suggestion[] }>;
```
- **Refusals** (`RemoteError`, before any Groq call): switch off (503); drafts off (403 "Turn on drafted answers in
  Settings first."); no CV / not PDF / no text (422); no key (503); already used for this session (429 "Suggestions
  were already made for this form."); session not the user's, ended, off the form host (as `remoteAnswer`).
- **Request**: system prompt (rules of FR-1.5) + user message:
  ```text
  <profile>location: …\nschool: …\ndegree: …\nfield of study: …\ngraduation year: …\nauthorized to work: yes|no\nneeds sponsorship: yes|no</profile>
  <cv>…</cv>
  <questions>
  1. [select] Please select the country where you currently reside.
     options: Afghanistan | Albania | …
  2. [text] Who is your current or previous employer?
  </questions>
  Reply with JSON only: {"1": "<option or short answer>", "2": "skip", …}
  ```
  Angle brackets are removed from labels and options (as `redraftMessages`). Size cap: option lists are cut from the
  longest first, then questions from the end, until the user message is ≤ 30 000 chars.
- **Reply**: `parseSuggestions` takes `{ "<n>": string }`; per field: `"skip"` (any case) → none; select/radio →
  the option whose `normalizeQuestion` equals the answer's, else none; text/search ≤ 200, long ≤ 500 chars after
  trimming and whitespace collapse, else none. Not an object → no suggestions at all.
- **Failure** of Groq (429, 5xx, timeout, network, empty): `{ suggestions: [] }`, status 200; the slot stays spent.
- **Log**: `console.info('Suggestions:', { asked, suggested, skipped, dropped })`, counts only.

### 3.2 Remember
```ts
type MemoryResult = 'saved' | 'not_saved' | 'full' | 'too_long';
answerField(sb, authUserId, sessionId, key, value, mode, query?, remember?: boolean)
  : Promise<{ field: FormField; memory?: MemoryResult } | { options: string[] }>;
```
- Only when `remember`, `mode === 'set'`, the field read back is `rememberable`, and its value is not empty.
- Value saved: the string (option labels for select, radio and search). Over 1 000 chars → `too_long`, nothing sent.
- `question` = label (≤ 300 chars from `readFields`), `question_key` = `normalizeQuestion(label)`.
- Select by key → update `answer, updated_at`, or insert. Insert error `P0001` (cap trigger) → `full`; `23505` →
  update once; anything else → `not_saved`. Never throws: the write already happened.
- Answers are never logged; errors log the code only.

### 3.3 Schema (`db/schema.sql`)
```sql
DROP POLICY IF EXISTS "user_answers_insert_own" ON user_answers;
CREATE POLICY "user_answers_insert_own" ON user_answers
    FOR INSERT TO authenticated
    WITH CHECK (user_id IN (SELECT id FROM users WHERE auth_user_id = auth.uid()));
-- grants block: 'GRANT INSERT (user_id, question, question_key, answer) ON user_answers TO authenticated'

CREATE OR REPLACE FUNCTION enforce_user_answers_cap() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_user = 'authenticated' OR auth.role() = 'authenticated' THEN
        PERFORM pg_advisory_xact_lock(hashtext('user_answers_cap'), NEW.user_id::int);
        IF (SELECT count(*) FROM user_answers WHERE user_id = NEW.user_id) >= 200 THEN
            RAISE EXCEPTION 'saved answers cap reached' USING ERRCODE = 'P0001';
        END IF;
    END IF;
    RETURN NEW;
END $$;
-- BEFORE INSERT trigger user_answers_cap
```
The pipeline (service role) keeps its own `MEMORY_CAP` check and is not affected by the trigger.

### 3.4 Fill-time memory and rules (`fill.ts`)
```ts
export function locationChoice(labels: string[], location: string): number; // -1: none or several
fillPage(page, plan, profile, cv, saved?: Map<string, string>): Promise<FillResult>;
export function openEnded(plan: FillPlan | null, label: string): boolean;
// web/src/lib/remember.ts
export function rememberable(f: FormField): boolean;
```
- Education guard: `const HIGH_SCHOOL = /\b(high|secondary)\s+school\b/;` every education rule adds
  `!HIGH_SCHOOL.test(c.text)`.
- Graduation year adds: `year\s+of\s+(\w+\s+){0,3}graduation`, `expected\s+graduation`, `when\s+do\s+you\s+graduate`.
- Location: when the matched control is a combobox, `pickBy(page, control, (l) => locationChoice(l, location), city)`
  with `city` = the part before the first comma.

### 3.5 Page and panel
- `StartResult` gains `canSuggest: boolean`, `saved: string[]` (labels) and `profileKeys: string[]`.
- Panel props gain `canSuggest`, `saved`, `profileKeys`, `suggest: () => Promise<Suggestion[]>`, and
  `answer(key, value, query, remember)` returns `{ field, memory? }`.
- Panel state: `suggested: Record<key, string>`, `remember: Record<key, boolean>` (default: on unless `long`),
  `suggesting: 'idle' | 'busy' | 'done'`.
- The Remember switch shows when `rememberable(f)`, the key is not in `profileKeys`, and the label is not in
  `drafted`. An `open_ended` question with no draft (drafts off) is long text, so its switch starts off; the server
  refuses to save it anyway (`openEnded`).
- The button shows when `canSuggest`, not yet used, and some Needs-you field is `rememberable`.

---

## 4. Testing & Verification Strategy

All offline: fake Supabase, fake provider and page, `fetch` swapped through `suggestDeps` / `redraftDeps`; fixtures
in `web/tests/fixtures/apply/`.

| Spec AC | Test |
|---|---|
| 1 | start makes no Groq request; `remoteSuggest` makes one; second → 429, no request; drafts off / no CV / DOCX / no key → refused, no request. |
| 2 | captured request body: no EEO label, no email or phone, no saved answer, no description, no `open_ended` or checkbox label; 26 fields → 25 sent; a 250-option country list is cut to fit 30 000 chars. |
| 3 | replies: valid option and text → suggestions on the right keys; option not offered, over-long text, "skip", non-JSON → none; 429 and timeout → `[]`, session row unchanged. |
| 4 | fake page records every write: none during `suggestAnswers`. |
| 5 | `answerField` with `remember`: kept write saves (insert, then update on a second answer); switch off, EEO, file, checkbox, checks, `open_ended` → no DB call; read back empty → none; insert error → write still `{ field }`, `memory: 'not_saved'`; `P0001` → `full`; 1 001 chars → `too_long`. |
| 6 | `tests/test_schema_postgres.py` (integration marker): own insert works, insert for another user refused, 201st refused, over-length refused, others' rows invisible. |
| 7 | fixtures `lever-1.html` and an Ashby fixture with `saved`: text, select (by option) and radio fill; unknown option left empty; EEO never filled; result lists them as remembered. |
| 8 | `lever-1.html` with a full education profile: "High School Name" and "Year of High School Graduation" empty, university and intended graduation year filled; `greenhouse-4.html`: "Location (City)" claimed by the location rule; synthetic typeahead: "London, United Kingdom" picks the one London option, "London, UK" with three London options picks none; `locationChoice` unit tests. |
| 9 | the existing submit-trap guard runs over the FR-3 step and the rule fixes (no submit control clicked). |

Panel: `npm run check`, Svelte autofixer on `AnswerPanel.svelte`; demo mode at 375 px and 1280 px with a fake
provider (button, suggestion note, Use this, Remember switch), as in the panel's Task 4.3.

```bash
cd web && npm test && npm run check && npm run build
.venv/bin/python -m pytest tests/
ruff check . && ruff format --check .
.venv/bin/python -m mypy models.py config.py scrapers/
```
Schema on staging (`.venv/bin/python -m scripts.apply_schema --staging`) and the live check (spec §5.2) each need
the owner's go-ahead.

---

## 5. Risk Assessment & Safety Circuit Breakers

| Risk | Safeguard |
|---|---|
| A wrong AI pick reaches the employer | Never written without "Use this" or the user's own change; the field stays in Needs you; the user submits. |
| EEO or private data sent to Groq | Fields read on the server; `rememberable`/eligibility excludes `eeo`; profile facts are a fixed allow-list; tests inspect the request body. |
| Prompt injection from employer labels or options | Fenced as data, angle brackets removed; the reply can only become an option that already exists or a short plain-text value in a field the user confirms. |
| Groq free-tier tokens used up (shared with drafts and Redraft) | Button only, one call per session, ≤ 5 sessions per day, request ≤ 30 000 chars; a 429 just gives no suggestions. |
| Suggestion slot map lost on restart or split across instances | Accepted shortcut (as redraft): at worst one extra call per session. |
| Two panel answers racing past the 200 cap | Trigger takes an advisory lock per user, as the daily cap. |
| FR-3 slows the fill | One `readFields` plus ~3 round trips per matched field; only fields that are empty and have a saved answer. Measured in the live check. |
| A location option picked wrongly | Only when exactly one option starts with the city and contains the rest of the profile location; else left for the user. |
| Panel answers saved that the user did not mean to keep | Switch per answer (off for long text); Settings → Saved answers can edit or delete. |

### 6. Branch
The panel's work is uncommitted in this worktree. Before Phase 1 of the tasks: the owner commits and merges
`feat/remote-fill-answer-panel`, then this work starts on `feat/fill-fact-answers` from the updated `main`.
