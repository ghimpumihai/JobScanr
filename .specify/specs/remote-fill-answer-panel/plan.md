# Technical Implementation Plan: Fill it for me — Answer Panel and Phone Support

**Feature Slug**: `remote-fill-answer-panel`  
**Spec Reference**: [.specify/specs/remote-fill-answer-panel/spec.md](./spec.md)  
**Status**: Converged (2026-12-05)  

---

## 1. Architectural Strategy & Design Trade-offs

### 1.1 Approach
Everything builds on the spike's code in `web/src/lib/server/remoteApply/`. No schema change, no new dependency.

1. **One field model, read from the page.** `fill.ts` already tags and reads every control (`listControls`) and
   separately finds required empty ones (`requiredEmpty`). A new `readFields(page, hints)` returns every visible
   field (label, kind, options, current value, required, EEO flag) in one `evaluate` round trip. `requiredEmpty`
   is deleted: its labelling rules (legend, Lever `.application-label`, `aria-labelledby`, dedupe) move into
   `readFields`, and "required and empty" becomes a filter over its result. `typeAnswer` (Redraft) returns the same.
2. **One write path.** `writeField(page, key, value)` and `searchField(page, key, text)` in `fill.ts` find the field
   again by its key and reuse `setValue` / `pickOption` / the radio click already used for EEO radios. The server
   action `remoteAnswer` mirrors `remoteRedraft`: same session checks, same `onFormHost` check, same disconnect.
3. **Options for dropdowns.** Native `<select>`, radio and checkbox groups carry their options in the DOM (Lever,
   most of Ashby). Greenhouse's react-select comboboxes only render options once opened, so the Python fill plan
   adds the question API's option labels to each `for_user` entry (`options`), and `readFields` takes them as hints
   by field name. A combobox with no known options (Greenhouse's location search) becomes kind `search`: the user
   types, the server types it into the form and returns the options shown, the user picks one.
4. **Accuracy fixes** in `fill.ts`: `optionChoice(labels, wanted)` (exact, else one unique whole-word prefix);
   `setValue` fills radio groups through it; `pickOption` picks through it instead of its exact-text regex; after the
   fill, `readFields` is the source of truth for what is filled.
5. **Window size**: the page sends its view size with `remoteStart`; the server clamps it, passes it to Browserbase at
   create (`browserSettings.viewport`, present in the installed SDK 2.29.0 types) and sets it on the page with
   `page.setViewportSize` before opening the form (the Cloudflare path, harmless on Browserbase).
6. **Polling**: 5 s, paused while `document.hidden`, paused while a write is in flight; `checkSession` reads page
   text only when the CV input is gone. `isConfirmation` ignores text while the form is present, so this changes
   no result, only the work done per poll.
7. **UI**: a new `AnswerPanel.svelte` replaces the helper rail's label list. Phone (≤ 760 px): step `answer` (panel
   only, no iframe) → step `review` (live view full screen). Wider: panel beside the live view, as today's rail.

### 1.2 Alternatives considered
| Option | Why not |
|---|---|
| Open each combobox in the remote browser to read its options | ~2.5 s per click in Browserbase (spike), ×5–15 comboboxes on Greenhouse; the plan already has the options from the question API. |
| Dispatch synthetic key events in one `evaluate` to open react-selects | Untestable offline (fixtures have no scripts), fragile across react-select versions. |
| Screenshots instead of the live view | Out of scope (spec §2.2); the user must see and click Submit in the real form. |
| Stable field ids from the tag attribute (`data-jobscanr-control`) | Tags are renumbered on every `listControls`, and re-rendered elements lose them; a key from `name`/`id`/label survives both. |
| Mobile device emulation (UA, touch) | Fingerprint change, forbidden by constitution §1.5. Window size only. |
| Retrying Browserbase create without a viewport if it is refused | Code for a case not seen; the live check (Task in Phase 5) shows whether the free plan accepts it. |

### 1.3 Minimising new code
- `requiredEmpty` deleted, superseded by `readFields`; `fill-spike.mjs` keeps its own copy (a measuring script).
- Session lookup for `remoteAnswer` is shared with `redraft` through one helper (`openSession`) moved out of
  `redraft.ts`, not copied.
- Per-session write serialisation: an in-memory promise chain, same shortcut as redraft's counters (comment says so).

---

## 2. Component Boundaries & Critical Files

### 2.1 Python (batch)
- `jobs/apply/fill_plan.py`: `build_plan` adds `"options": [o.label for o in q.options]` to `no_confident_answer`
  entries that have options. Plans refresh within a day (`list_fill_plan_candidates`), so no migration.
- `tests/test_fill_plan.py`: a select question with no confident answer carries its option labels; a text one has none.

### 2.2 Web server (`web/src/lib/server/remoteApply/`)
- `fill.ts`:
  - `Control` gains `options: string[]` (a select's option labels) and `current: string` (value, or checked state).
  - `ForUserField` gains `options?: string[]`.
  - new `FormField`, `readFields(page, hints)`, `writeField(page, key, value)`, `searchField(page, key, text)`,
    `optionChoice(labels, wanted)`.
  - `setValue`: radio groups through `optionChoice`; `pickOption`: chooses through `optionChoice`.
  - `fillPage`: ends with `readFields`; `FillResult.required` replaced by `FillResult.fields: FormField[]`; labels
    claimed as filled whose field reads back empty move to `unfilled`. `requiredEmpty` deleted.
  - `typeAnswer`: returns `FormField[]` (was required labels).
- `session.ts`:
  - `startSession(sb, authUserId, applicationId, size?)`: clamps size, `provider.create(size)`,
    `page.setViewportSize(size)`, returns `fields` beside today's `leftForUser`, `filled`, `drafts`.
    `leftForUser` keeps only labels with no matching field (file questions, questions the form does not show).
  - `checkSession`: file-input count first; page text read only when it is 0.
  - new `openSession(sb, authUserId, sessionId)` (moved from `redraft.ts`): owner, open, not too old, signed,
    provider connection → `{ row, platform, connection }`.
  - new `answerField(sb, authUserId, sessionId, key, value, mode)`; `mode` is `set` or `search`.
- `provider.ts`: `create(size?)`; Browserbase passes `browserSettings.viewport`; Cloudflare ignores it (the page
  resize in `startSession` covers it).
- `redraft.ts`: uses `openSession`; `leftForUser` in its result becomes `fields`.

### 2.3 Web routes and UI
- `web/src/routes/(app)/inbox/+page.server.ts`: `remoteStart` reads `vw`/`vh`; new `remoteAnswer` action (thin,
  through `remote()`), reading `key`, `value`, `mode`.
- `web/src/lib/components/AnswerPanel.svelte` (new): "Needs you" and "Filled for you" groups, one native control per
  kind, a per-field status line (`role="status"`), Redraft cards passed through as a snippet.
- `web/src/routes/(app)/inbox/fill/+page.svelte`: sends the view size; renders `AnswerPanel`; phone steps
  `answer` / `review`; removes the phone refusal; polling 5 s with visibility pause; demo mode shows the panel with
  sample fields (no live view, writes echo locally) so the 375 px check needs no provider.
- `web/src/app.css`: rail width for the panel; `.review` full-screen live view on phone (`100dvh` minus the bar).

### 2.4 Tests
- `web/tests/fill-fixtures.test.mjs`: `readFields` on the 17 saved forms (no network) gives the same required-empty
  labels as the deleted `requiredEmpty` did (expected lists captured before deleting it); `writeField` for text,
  select, radio, checkbox group; refusals (unknown key, option not offered, kind mismatch); `optionChoice` exact,
  prefix, ambiguous; a planned radio group fills; a select that resets its value on change is reported unfilled;
  the submit trap stays clean through every write.
- `web/tests/remote-apply-actions.test.mjs`: `remoteAnswer` refusals (wrong owner, ended, unsigned, off form host),
  two writes for one session run one after the other; start clamps and passes the size; check skips the text read
  while the form is present; redraft still works through `openSession`.
- `web/tests/remote-providers.test.mjs`: Browserbase create sends `browserSettings.viewport` only when a size is given.
- `tests/test_fill_plan.py`: options on `for_user` entries.

### 2.5 Docs
- Spike `tasks.md`: one line under Task 7.4 pointing to this spec (the pilot continues on the new panel).

---

## 3. Data Flow & Interfaces

### 3.1 Types (`fill.ts`)
```ts
export type FieldKind = 'text' | 'long' | 'select' | 'radio' | 'checks' | 'checkbox' | 'search' | 'file';
export interface FormField {
  key: string;            // 'name:<name>' | 'id:<id>' | 'label:<normalizeQuestion(label)>'
  label: string;          // ≤ 300 chars, text only
  kind: FieldKind;
  options?: string[];     // select/radio/checks; ≤ 300 entries, each ≤ 200 chars
  value: string | string[]; // current value; option label for select/radio; labels for checks; 'yes'/'' for checkbox
  required: boolean;
  eeo?: boolean;          // equal-opportunity: never logged or stored
}
export function readFields(page: Page, hints?: Record<string, string[]>): Promise<FormField[]>;
export function writeField(page: Page, key: string, value: string | string[]): Promise<FormField | null>; // null: not found / refused
export function searchField(page: Page, key: string, text: string): Promise<string[] | null>;          // options shown
export function optionChoice(labels: string[], wanted: string): number;                                // index or -1
```
- Kind: textarea → `long`; select → `select`; radios sharing a name → `radio`; checkboxes sharing a name with ≥ 2
  boxes → `checks`, one box → `checkbox`; `role=combobox` → `select` when hints give options, else `search`;
  file → `file`; other inputs → `text`. Captcha frames are never read (main frame only, as today).
- Key: `name` when unique to the field (radio/check groups share it by design), else `id`, else the label key.
  Two fields with the same key are both left out of writes (`writeField` refuses an ambiguous key).
- **Option cap: 300, not the spec's proposed 200**: country selects have ~250 options; 200 would hide some.
  Proposed numbers to confirm in this plan's approval.

### 3.2 Answer write (`remoteAnswer`)
```
page → POST ?/remoteAnswer {id, key, value | value[], mode: set|search}
  remote() → answerField: isEnabled → openSession (owner, open, ≤ 13 min, signed, connection)
    → serialise on session id → connect → firstPage → onFormHost? else 409, nothing written
    → mode=set: writeField(page, key, value) → null → 409 "That question changed; answer it in the form."
                                             → field → { field }
       mode=search: searchField(page, key, text) → { options }
    → disconnect (finally)
```
- Server-side validation, before any write: `key` ≤ 600 chars; text value ≤ 5 000 chars; each list ≤ 300 values;
  `writeField` re-reads the field now and refuses a value that is not one of its current options, or a kind of
  write the field does not take (no file writes at all).
- Clicks allowed in `writeField`: the field itself, `role=option` entries (through `clickOption`'s check), a radio's or
  checkbox's own `<label for>` or input. `stayHome` runs before each write.
- `value` never appears in logs or error messages; errors log `errorName` only, as elsewhere.

### 3.3 Start
- `remoteStart` form adds `vw`, `vh` (integers). Clamp: width 320–1600, height 400–1200 (amended 2026-12-05 from 360/560, spec FR-5); non-integers → no size.
- `StartResult` adds `fields: FormField[]`; `leftForUser` keeps labels with no field; metrics from the read-back:
  `fields_filled` = planned fields whose read-back value is non-empty.

### 3.4 Page states
```
starting ─► open{view: 'answer' | 'review'} ─► done | error
            phone: 'answer' first (no iframe); "Review and submit" → 'review' (iframe); "Back to answers" → 'answer'
            wider: one view, panel + iframe side by side
```
- Polling runs in both views; paused on `visibilitychange` hidden and while any write is pending.
- Leaving the page still ends the session (`pagehide`, unmount), unchanged.

### 3.5 Errors
| Case | Result |
|---|---|
| Field gone or ambiguous key | 409, field marked "changed, check it in the form"; session stays open |
| Page off the form host | 409, nothing written (same text as Redraft) |
| Session ended / too old / unsigned | 409 "This fill session has ended." |
| Value not an option / too long | 400, nothing written |
| Read-back after write fails | field shows "check this one in the form" |
| `readFields` at start times out (5 s) | `fields: []`; panel shows today's label list (`leftForUser` + unfilled) |

---

## 4. Testing & Verification Strategy

- All web tests offline: fixtures in real headless Chromium with every request aborted (existing harness); session
  and action tests with the existing fake provider, fake page and fake Supabase.
- Before deleting `requiredEmpty`, record its output on all 17 fixtures as the expected lists for `readFields`.
- Edge cases: re-rendered field between read and write; two radio groups with the same label; checkbox group with
  one ticked box; select whose option text differs only in case/punctuation; empty `value` (clears a text field,
  unticks nothing for groups: an empty answer for a group is refused); `search` with no results (empty list, field
  cleared and list closed).
- UI: Svelte autofixer on changed components, `npm run check`, `npm run build`; demo mode at 375 px and 1280 px,
  keyboard only (Tab through panel, answer each kind, Review and submit, Back).
- Commands:
  ```bash
  cd web && npm test && npm run check && npm run build
  .venv/bin/python -m pytest tests/test_fill_plan.py
  .venv/bin/python -m pytest tests/
  ruff check . && ruff format --check .
  .venv/bin/python -m mypy models.py config.py scrapers/
  ```
- Live check (spec §5.2), needs the owner's go-ahead per run: one Greenhouse, one Lever, one Ashby posting, laptop and
  phone; Browserbase viewport accepted; tap-to-Submit works in the live view on the phone. Nothing submitted unless
  the owner chooses to apply.

---

## 5. Risk Assessment & Safety Circuit Breakers

| Risk | Mitigation |
|---|---|
| A write lands in the wrong field | Key re-resolved at write time; ambiguous keys refused; kind and option checked against the live field; read-back returned to the user. |
| A write triggers Submit | Only `role=option`, field, and own-label clicks; `clickOption` refusal kept; fixture submit trap over every write path. |
| Employer text injected into JobScanr | Labels/options capped and rendered as text (Svelte escaping, no `{@html}`). |
| EEO answers leak | Values only in the owner's response; never in `remote_apply_sessions`, logs or errors; panel does not prefill them into anything else. |
| Option hints out of date (plan older than the form) | Hints only fill a combobox's option list; a pick that the form lacks fails the write and the read-back says so. |
| Viewport refused by Browserbase's plan | Start fails with the existing error and Apply link; seen in the live check before the pilot uses it. |
| Phone cannot tap Submit in the live view | Spec §5.4 fallback: "Submit from a computer" and the Apply link; spec amended. |
| Remote browser load from writes | One write at a time per session; each is one connect + a few actions, the same cost as a Redraft. |
| In-memory write lock with several server instances | `shortcut:` comment; the pilot runs one instance. Same limit as Redraft's counters. |
| Daily cap, kill switch, 13-min limit | Unchanged; `remoteAnswer` goes through `isEnabled` and the session age check. |
