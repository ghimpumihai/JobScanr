# Feature Specification: Fill it for me — Answer Panel and Phone Support

**Feature Slug**: `remote-fill-answer-panel`  
**Status**: Converged (2026-12-05); Task 5.3's own-account pilot (laptop and real phone) is the owner's  
**Issue Reference**: follows #129 (remote-browser apply spike), #137, #141, #142  
**Created**: 2026-12-05  

---

## 1. Problem Statement & User Value

### 1.1 Problem (owner's report, 2026-12-05, from the pilot, Task 7.4 of the spike)
Fill it for me works, but finishing the form is slow and error-prone:

1. **Laggy.** Every click and keystroke the user makes goes through the provider's live view: a video-like stream of
   a browser in a data centre. Each round trip takes a noticeable delay (the spike measured ~2.5 s per click in
   Browserbase). On top of that, the page polls every 3 s, and each poll opens a new CDP connection to the same
   remote browser and reads up to 20 000 characters of page text, competing with the stream for that browser.
2. **Too small.** The remote browser renders at its own default window size, and the live view scales that window
   down to fit the iframe. On a laptop the form text comes out small, and the `100vh - 220px` iframe shows only part
   of a long form at a time.
3. **Misses inputs.** Some dropdowns, radio groups and other controls stay empty after the fill, and the user only
   finds them by scrolling the small live view. Known causes in `web/src/lib/server/remoteApply/fill.ts`:
   - radio groups are never filled except equal-opportunity ones (`setValue` returns false for `radio`);
   - a dropdown option must match the planned or saved label exactly (case and spaces aside), so "Yes" does not
     pick "Yes, I am authorized";
   - a dropdown counts as filled when the option was clicked, without reading back that the form kept it;
   - the "Needs you" list shows labels only, so the user still has to find each field in the live view.
4. **No phone use.** Phones are refused outright ("Fill it for me needs a computer"), because the live view has no
   phone keyboard.

### 1.2 Idea
Move the user's part of the work out of the stream and into JobScanr itself:

- After the fill, JobScanr reads the form's fields back from the remote browser (label, kind, options, current value,
  required) and shows them in an **answer panel**: native JobScanr inputs (text, dropdown, radio, checkbox), fast and
  phone friendly. "Needs you" fields come first; filled fields are listed below and can be changed.
- The user answers in the panel; JobScanr types those answers into the remote form, the same way it types a redraft
  today (`typeAnswer`), and reads the result back.
- The live view becomes the **review and submit** step: the user looks over the finished form and clicks Submit
  there, as now. The remote browser's window is sized to the user's screen (a narrow window on a phone, so the
  employer's form shows its own mobile layout), so nothing is scaled down.

The user still clicks Submit in the employer's form, and JobScanr still records Applied only from the confirmation
page (constitution §1.5, unchanged).

### 1.3 Users
- **Job seeker** (pilot: the owner; the feature stays limited to the remote-apply allowlist): on a computer or a
  phone, answers the remaining questions in JobScanr, checks the form, clicks Submit.

### 1.4 Expected outcome
- Answering a question in the panel shows no stream delay (local input; one server write per answer).
- No form field the fill missed goes unnoticed: every empty required field is listed in the panel with its options.
- Fill it for me can be used end to end on a 375 px wide phone screen.

---

## 2. Scope & Boundaries

### 2.1 In Scope
1. **Field read-back** after the fill: for every visible control on the form (main frame only, never captcha frames),
   its question label, kind (text, long text, dropdown, radio group, checkbox / checkbox group, file), options for
   dropdowns, radios and checkbox groups, current value, and whether it is required.
2. **Answer panel** on the fill page: one native input per field; "Needs you" first (required and empty, then
   questions from the plan's `for_user`), then "Filled for you" (collapsed, editable). The existing draft cards
   (Redraft) stay as they are, inside the panel.
3. **Write an answer**: one server action per answer (or a batch from one "Put answers in the form" press) that sets
   the value in the remote form and returns the field's value as read back afterwards.
4. **Fill accuracy fixes** in `fill.ts`:
   - planned and saved answers fill radio groups, by option label;
   - dropdown and radio option matching accepts one unique option that starts with the wanted label as whole words
     ("Yes" → "Yes, I am authorized"), and still never guesses between two candidates;
   - every field reported as filled is read back; a field the form did not keep is reported as needing the user.
5. **Window sizing**: the remote browser's window is created at the size of the user's view area (width and height
   sent from the page at start, clamped to a fixed range), so the live view shows it at 1:1.
6. **Lighter status checks**: polling no longer competes with the live view (see FR-6).
7. **Phone layout**: the fill page works at 375 px and up: the panel first, then a "Review and submit" step with the
   live view filling the screen. The current phone refusal is removed.

### 2.2 Out of Scope (Pushback)
- **Any automated Submit click**, captcha solving, stealth, user-agent or fingerprint changes, proxies (constitution
  §1.5). The phone window is a narrow window, not a pretend phone.
- Saving panel answers to the answer memory automatically (a follow-up: a "Save for next time" tick would reuse
  `user_answers`). EEO answers would never be saved this way.
- Uploading files other than the CV from the panel (cover letters, portfolios): such fields are listed with "add it
  in the form on a computer".
- Multi-page forms and new platforms (Workday, SmartRecruiters, Teamtailor).
- Changing provider, session length (13 min app / 15 min provider) or the daily cap.
- Replacing the live view with screenshots.

---

## 3. Functional Requirements

### FR-1 Field read-back
- Runs at the end of `remoteStart` (after the fill, before the browser disconnects) and after each answer write.
- Returns, per field: a field id, label, kind, options (labels only, max 200 per field), current value, required.
- The field id lets the server find the same control again; it is not trusted on its own (FR-3).
- Labels and options come from an employer's page: shown as text only, never as HTML, and capped in length
  (label 300 chars, option 200 chars).
- Equal-opportunity fields: their current value is shown only to the owner in the panel, never logged, stored in
  `remote_apply_sessions`, or sent anywhere else (spec §FR-7 of the spike; GDPR Art. 9).
- Hidden controls, `type=hidden`, submit controls and captcha frames are left out.
- Read-back over the whole form is bounded in time (proposed 5 s); on timeout the panel falls back to today's
  label-only "Needs you" list and the live view.

### FR-2 Answer panel
- "Needs you" lists required-and-empty fields plus the plan's `for_user` questions, each with a native control of
  the matching kind; dropdowns and radio groups offer exactly the options read from the form.
- "Filled for you" lists the filled fields with their current values; each can be edited the same way.
- File fields: the CV shows as attached or not; other file fields say "add it in the form on a computer".
- A field that disappears from the form (the form re-rendered) is shown as "changed, check it in the form".
- Answer controls are labelled and keyboard reachable; status changes are announced (`role="status"`).

### FR-3 Writing an answer
- Input: session id, field id, value. The session must be the user's own, open, and signed (as for `remotePoll`).
- The page must still be on the form host (`onFormHost`); otherwise nothing is written (`LeftFormError` path).
- The value is written only to the control with that field id, of the kind the panel showed; a dropdown, radio or
  checkbox value must be one of the options read back for it. Anything else is refused, never written elsewhere.
- Text answers are capped (proposed 5 000 chars) and typed as plain text.
- No clicks other than: focusing the field, opening its dropdown, choosing an option (`role=option` check stays),
  ticking a radio or checkbox. Never a button or submit control.
- Returns the value read back; if the form did not keep it, the panel says so and points to the live view.
- Writes for one session run one at a time (a second waits for the first), so two answers never interleave keystrokes.
- If the user typed in the live view meanwhile, a panel write overwrites that field only; the panel re-reads values
  before showing the review step.

### FR-4 Fill accuracy
- Radio groups (non-EEO) are filled from planned or saved answers by option label; a radio group with no answer is
  left empty for the user.
- Option matching order: exact label (case, spaces and punctuation aside); else the one option whose label starts
  with the wanted label as whole words; else no choice. Two or more candidates → no choice.
- After the fill, each field counted as filled is read back; one that is empty is moved from `filled` to "Needs you".
- The fill's metrics (`fields_planned`, `fields_filled`, `fields_unfilled`) count the read-back result.

### FR-5 Window sizing
- `remoteStart` takes the view area's width and height from the page; the server clamps them (width 320–1600 px,
  height 400–1200 px; amended 2026-12-05 from 360/560 so a phone's window can match its live view) and creates the
  remote browser at that size before opening the form.
- On a phone the size is the Review step's live-view area (the iframe under the bars, less the provider's address
  bar), so the whole window shows at 1:1.
- Missing or invalid sizes use the provider's default (today's behaviour).
- Only the window size changes: no user-agent, touch emulation, device emulation or other fingerprint change.

### FR-6 Status checks
- Polling runs every 5 s (was 3 s) and pauses while the tab is hidden; a check resumes at once when it is shown again.
- A poll reads the page URL first and reads page text only when the URL changed since the last poll or the CV input
  is gone; confirmation detection (`isConfirmation`) is unchanged in what it accepts.
- Polling stops while an answer write is in flight (the write's own read-back covers that moment).

### FR-7 Phone flow (≤ 760 px wide)
- Step 1 "Answer": the panel, full width; the live view is not loaded yet, so the stream does not run while the user
  answers. A "Review and submit" button moves on.
- Step 2 "Review and submit": the live view fills the screen below a slim bar ("Back to answers", status, captcha
  banner); the user taps Submit in the form. Typing in the live view is not expected on a phone: the
  page says to change answers from step 1.
- Amended 2026-12-05, after the Android emulator check: the live view takes taps but no touch scrolling and opens no
  phone keyboard. Step 2 has Up, Down (half a window) and Go to Submit buttons; the server scrolls the form on the
  session's page with the same checks as a write (owner, open, signed, form host, one at a time). Submit is only
  brought into view, never clicked. The fill page turns off pull-to-refresh, which would reload it and end the
  session.
- Wider screens show both at once, panel beside the live view, so there is no step switch.
- If the live view cannot be used (provider refuses touch, captcha needs typing), the page offers the employer's
  Apply link, as today's error state does.

### FR-8 Errors and limits (unchanged unless stated)
- Session age limit, kill switch, daily cap, one open session per application, release on failure: as today.
- A failed write leaves the session open and shows the error on that field only.
- A failed read-back after a write shows "check this one in the form" for that field.

---

## 4. Constitution & Invariant Checks

- [x] Respects database pooler requirements (no new database path; no connection held while the remote browser works;
      reads and writes stay on the user's Supabase session with RLS).
- [x] Respects zero-disk file storage (no change to CV handling: still `setInputFiles` from a buffer).
- [x] Respects rate limits: no new ATS requests; status checks get lighter (FR-6); provider sessions per user are
      unchanged (daily cap 5).
- [x] Respects ATS submission safety gate: JobScanr writes field values only; the user clicks Submit in the employer's
      form; Applied is recorded only from the confirmation page; no captcha interaction, no fingerprint change.

---

## 5. Acceptance Criteria

### 5.1 Behaviour
1. After a fill, the panel lists every required empty field of the form with its real options; none is missing
   compared with `requiredEmpty`'s list (offline fixture test over the 17 saved forms).
2. Answering a dropdown, radio, checkbox and text field in the panel puts that value in the form (fixture test, read
   back from the DOM), and a value that is not one of the field's options is refused.
3. A write to a field id that does not exist, or after the page left the form host, writes nothing (test).
4. No write path clicks a button or submit control (the existing "fails if any submit control is clicked" fixture
   guard covers the new write path).
5. Radio groups and "starts with" options fill from planned answers; two matching options → nothing chosen (tests).
6. A dropdown the form did not keep is reported as needing the user, not as filled (test with a fixture that drops
   the value).
7. The remote browser is created at the clamped size sent by the page; out-of-range or missing sizes fall back
   (provider tests with a fake SDK / fake CDP).
8. Polling: 5 s interval, paused when hidden, no page-text read when the URL is unchanged and the form is present
   (unit test of the check with a fake page).
9. At 375 px: no horizontal scroll, the panel is usable with the keyboard, the review step's live view fills the
   width (demo mode with a fake provider, as in the spike's Task 5.2).

### 5.2 Live check (needs the owner's go-ahead each run; nothing submitted)
- One Greenhouse, one Lever and one Ashby posting the owner wants to apply to, from a laptop and from a phone:
  answer in the panel, check the values in the live view, owner decides whether to submit.
- Record: fields in "Needs you" before and after the panel, any field the panel missed, time from opening Fill it
  for me to Submit, whether tapping in the live view works on the phone. Target: no missed required field, and the
  median time under the spike's 1–1.5 min goal.

### 5.3 Tests and quality
- Unit tests in `web/tests/` (`node --test`) for read-back, write validation, option matching, window sizing, polling.
- Fixture tests extended in `web/tests/fill-fixtures.test.mjs` (no network).
- `cd web && npm test`, `npm run check`, `npm run build`; Svelte autofixer on changed components.
- Repo gates unchanged: `ruff check .`, `ruff format --check .`, `mypy`, `python -m pytest tests/`.

### 5.4 Open questions for approval
1. Does tapping in the Browserbase and Cloudflare live views work on a phone (scroll, tap a button, tap a checkbox
   captcha)? Not verified; checked in the plan's research and the live check. If it does not, the phone flow ends at
   step 1 with "Submit from a computer" plus the Apply link, and this spec is amended.
2. Proposed numbers to confirm: poll 5 s; window clamp 360–1600 × 560–1200; text answer cap 5 000; read-back 5 s.

Answers (2026-12-05, Browserbase on the Android emulator; Cloudflare not checked):
1. A tap focuses the remote field and key events arrive, but no phone keyboard opens and touch drags do not scroll
   the form. Resolved without ending the phone flow: answers in step 1, scroll buttons in step 2 (FR-7 amendment).
   A checkbox captcha tap was not tried.
2. Window clamp changed to 320–1600 × 400–1200 (FR-5); the other numbers stand.
