# Feature Specification: Fill it for me — Fact Answers (CV suggestions, remembered answers, rule fixes)

**Feature Slug**: `fill-fact-answers`  
**Status**: Approved (2026-12-06)  
**Issue Reference**: follows `remote-fill-answer-panel` (Converged 2026-12-05, not yet merged), `answer-memory`,
`llm-open-question-drafts`  
**Created**: 2026-12-06  

---

## 1. Problem Statement & User Value

### 1.1 Problem (from the answer-panel pilot, `remote-fill-answer-panel/tasks.md` Task 5.3, 2026-12-05)
After the fill, the answer panel's **Needs you** list is still long: 14 fields on Stripe (Greenhouse) and 13 on
Palantir (Lever). Most of them are not essays and not choices only the candidate can make. They fall in three groups:

1. **Facts already in the CV or profile**, asked in the employer's own words:
   "Who is your current or previous employer?", "What is your current or previous job title?",
   "Please select the country where you currently reside.", "Are you currently enrolled in a degree programme, or did
   you complete a degree within the last 12 months?", "Language Skill(s)".
2. **Facts only the candidate knows, asked again on every form**: "When are you available to start full-time?",
   "Do you have any, or anticipate any upcoming offer deadlines?", "Please tell us how you heard about this
   internship opportunity.", salary, notice period. Answer memory (`answer-memory`) fills these only on Greenhouse,
   only from Settings, and only for questions the pipeline's plan listed. Answers typed in the panel are forgotten.
3. **Rule misses** in `fill.ts`'s standard fields:
   - "Location (City)" (Stripe, a location typeahead) was reported unfilled on all three runs, while the panel's
     Find for "Lon" picked "London, England, United Kingdom" and the form kept it.
   - On Palantir (Lever) "High School Name" and "Year of High School Graduation" both match the school rule
     (`\bschools?\b`), and each standard key fills only the first matching field in form order. With an education
     profile, the university name goes into "High School Name" (it comes first) and "Which university are you
     currently attending or did you last attend?" is left empty. (The pilot's test person had no education, so this
     did not show; checked against the rules on 2026-12-06.)
   - "Please include your intended graduation year …" already matches the graduation-year rule; the wording
     "Year of … Graduation" does not.

### 1.2 Users
- **Job seeker** on the remote-apply allowlist, using Fill it for me on a computer or a phone.

### 1.3 Expected outcome
- With one press of "Suggest answers from my CV", fact questions answerable from the CV or profile get a suggested
  answer in Needs you that the user only checks.
- A question answered once in the panel fills itself on later forms, on Greenhouse, Lever and Ashby.
- The rule misses above fill correctly, or stay empty for the user, with no AI involved.
- The user still checks every answer and clicks Submit in the employer's form (constitution §1.5).

---

## 2. Scope & Boundaries

Decisions made on 2026-12-06 (owner chose all three parts):
- AI suggestions reuse the existing drafts opt-in (`users.llm_drafts_enabled`); no new setting.
- An AI suggestion is never typed into the form until the user confirms it in the panel.
- Equal-opportunity (EEO) questions are never sent to Groq and never saved to answer memory.
- Suggestions run only when the user presses "Suggest answers from my CV", not after every fill (saves tokens on
  forms the user abandons).
- Proposed limits accepted: 25 fields per call, 30 000-char request cap, 25 s timeout, suggestion caps 200 / 500.
- "Remember this answer" is off by default for long text, on for the other kinds.

### 2.1 In Scope
1. **A. Suggestions from the CV**: a "Suggest answers from my CV" button in the panel makes one Groq call per fill
   session for the Needs-you fact questions; the answers show in the panel as suggestions to confirm or change (FR-1).
2. **B. Remember panel answers**: an answer put in the form from the panel is saved to answer memory, with a
   per-answer switch (FR-2); saved answers are filled by exact question text at fill time on every platform (FR-3).
3. **C. Rule fixes** in `fill.ts`: high-school exclusion, more graduation-year and university wordings, and
   "Location (City)" as a location typeahead (FR-4).

### 2.2 Out of Scope (Pushback)
- **Writing an AI answer into the form without the user's confirmation**, and any automated Submit (constitution §1.5).
- **Consent, attestation and opt-in questions** (WhatsApp opt-in, interview-recording consent, legal attestations):
  never suggested; the user answers them.
- **Single checkboxes and checkbox lists**: not suggested (a tick is usually consent; lists are rare). Revisit if
  the pilot shows many fact checkbox lists.
- **Essay questions**: drafts (`llm-open-question-drafts`) own them; plan entries with reason `open_ended` are not
  suggested and not saved to memory.
- **Groq matching of rephrased questions at fill time**: fill-time memory is exact text only (FR-3). Rephrased
  matching stays in the pipeline, Greenhouse only, as today.
- **Sending saved answers to Groq** (answer-memory FR3.5 stands), the job description, email, phone, or EEO answers.
- **Suggestions for DOCX CVs**: the web app reads PDF text only today (`redraft.ts` `cvText`); DOCX gets no
  suggestions, as Redraft does now.
- **New platforms, multi-page forms, retries or model fallbacks for the suggestion call**.
- **A new opt-in setting**; the Settings disclosure text is updated instead (FR-1.9).

### 2.3 Dependency
- `remote-fill-answer-panel` must be committed and merged to `main` first: this feature extends its `readFields`,
  `writeField`, `answerField`, the `remoteAnswer` action and `AnswerPanel.svelte`. Today that work is uncommitted in
  the `feat/remote-fill-answer-panel` worktree.

---

## 3. Functional Requirements

### FR-1 Suggestions from the CV (part A)
1. **Who**: users with `llm_drafts_enabled` on, a readable PDF CV (as for Redraft), and `GROQ_API_KEY` set on the
   server. Otherwise the panel shows no button and no call is made.
2. **When**: only when the user presses "Suggest answers from my CV" in the panel, never automatically. The button
   shows when FR-1.1 holds and Needs you has at least one field FR-1.3 would send; it shows "Looking in your CV…"
   while the call runs and is gone once the call returns, so it can be used once per fill session. The server
   enforces that limit too: a second request for the same session is refused, also after a page reload.
3. **Which fields**: fields in Needs you (required and empty after the fill and after FR-3) of kind text, long,
   select, radio or search, that are not EEO, not file fields, and not plan `open_ended` entries. At most 25 fields
   per call; beyond that, the first 25 in form order.
4. **What is sent**: per field, its label (≤ 300 chars) and, for select and radio, its option labels (≤ 200 chars
   each, as read back); the CV text (≤ 8 000 chars, as for drafts); and these profile facts when set: location,
   education (school, degree, field of study, graduation year), and the work-authorization and sponsorship answers
   from `screening_defaults`. Nothing else: no email, phone, EEO answers, saved answers or job description. The whole
   request is capped (proposed 30 000 chars of user content); option lists are cut first, then fields from the end.
5. **Prompt rules**: answer only from the CV and profile facts given; pick an option only when the CV or profile
   supports it; never invent dates, years, numbers, grades, employers or titles; reply "skip" for anything only the
   candidate can decide or that the CV does not state, including salary, start date, notice period, offer deadlines,
   how they heard about the role, consent or opt-ins, and GPA unless the CV states it. Employer text (labels and
   options) is passed as data, fenced, with angle brackets removed, as Redraft does.
6. **Reply handling** (untrusted output): one answer or "skip" per field, by field position. An option answer is
   kept only when it equals one of that field's options (case and spaces aside; `optionChoice`'s exact step, no
   prefix guessing). A text answer is plain text, trimmed, ≤ 200 chars for text and search, ≤ 500 for long; empty or
   longer answers are dropped. An unreadable reply drops every suggestion.
7. **Display**: each kept suggestion is set in that field's panel control and marked "Suggested from your CV —
   check it". The field stays in Needs you. Nothing is written to the form until the user presses that field's
   confirm (or changes the value and puts it in), which uses the existing `remoteAnswer` write. For a search field
   the suggestion is the Find text; the user still picks the option.
8. **Failures**: 429, 5xx, timeout (proposed 25 s) or no reply: no retry; the panel shows "No suggestions this time"
   and works as without this feature. The fill session is never ended or failed by this call.
9. **Settings**: the drafted-answers disclosure says that, with the setting on, the CV text, the profile facts in
   FR-1.4 and the questions of a form being filled are sent to Groq, and that the free daily token allowance is
   shared with drafts and Redraft.
10. **Logging**: counts only (fields asked, suggested, skipped, dropped); never labels, options, answers or CV text.

11. **Amended 2026-12-06 (owner's Phase 3 instruction: leave ambiguous salary/currency, sponsorship/jurisdiction,
    essay and EEO answers to manual review):** suggestions are never asked for long-text questions, nor for salary,
    pay or currency, sponsorship, visa or right-to-work questions (`reviewOnly` in `web/src/lib/remember.ts`), and the
    work-authorization and sponsorship profile facts are no longer sent (FR-1.4 narrowed). The prompt also tells the
    model to skip preferences, opinions and motivation.

### FR-2 Remember panel answers (part B)
1. When the user puts an answer in the form from the panel and the form keeps it (read back not empty), the answer is
   saved to `user_answers` under that field's label: `question` = label (≤ 500 chars), `question_key` =
   `normalizeQuestion(label)`, `answer` = the value (an option's label for select, radio and search). A saved question
   with the same key is updated; otherwise a row is added.
2. Each such field in the panel has a "Remember this answer" switch. On by default for text, select, radio and
   search; off by default for long text. Not shown (never saved) for: EEO fields, file fields, single checkboxes,
   checkbox lists, plan `open_ended` entries, and fields matched to profile standard keys (name, email, phone, links,
   location, education).
3. Limits as answer memory: answer ≤ 1 000 chars (longer: not saved, the panel says so), at most 200 saved questions
   per user (beyond: not saved, the panel says so).
4. A failed save never fails the write: the field shows "In the form; not saved for next time".
5. Users can now add their own rows to `user_answers` (only their own, within the 200 cap and the column limits),
   enforced by the database, not only by the app. This amends answer-memory FR3.4 and AC12 ("inserting rows is
   backend-only").
6. Saved panel answers show in Settings → Saved answers like any other, where they can be edited or deleted.
7. Answers are never logged and never sent to Groq (answer-memory FR3.5).

### FR-3 Saved answers at fill time, every platform (part B)
1. During the fill, after planned and profile values, each still-empty field of kind text, long, select, radio or
   search (not EEO, not a standard profile field) whose `normalizeQuestion(label)` equals a saved question with a
   non-empty answer gets that answer:
   - text and long: typed;
   - select and radio: chosen through `optionChoice`; no confident option → left for the user;
   - search: the answer is typed as the search text and the option whose label equals the answer is picked; none or
     several → left for the user.
2. This applies on Greenhouse, Lever and Ashby. Greenhouse plan entries keep today's behaviour (linked and `similar`
   matches from the pipeline); FR-3 adds exact matches for fields the plan does not list. (Amended 2026-12-06 by
   FR-5: linked matches only with drafting on; salary and right-to-work ones only offered.)
3. Fields filled this way show under "Filled for you" marked "From your saved answers"; read-back rules apply as for
   any filled field (a value the form did not keep goes back to Needs you).

4. **Amended 2026-12-06 (owner's Phase 3 instruction):** a saved answer to a long-text question, or to a salary, pay,
   currency, sponsorship, visa or right-to-work question, is never typed at fill time; the panel offers it for the
   user to check and put in (one press), because the same words can mean another currency or country.
5. **Resolved 2026-12-06 (the owner approved stricter reuse):** the conflict flagged here (the Greenhouse plan path
   typing saved salary and right-to-work answers, and using `similar` links with drafting off) is settled by FR-5.

### FR-4 Rule fixes, no AI (part C)
1. **High school**: a field whose label mentions "high school" or "secondary school" matches no education rule, so
   it never takes the profile's school or graduation year and never uses up the school key.
2. **Graduation year**: also matches "year of graduation", "year of … graduation" (not high school),
   "expected graduation" and "when do you graduate". A dropdown takes the option equal to the year; a text field gets
   the year typed.
3. **University**: "which university / college" wordings ("Which university are you currently attending or did you
   last attend?") take the profile's school once the high-school field no longer takes it first; a dropdown with no
   matching option is left for the user (never "Other").
4. **Location typeahead**: "Location (City)" and other location fields that are search fields are filled the way
   the panel's Find does it: type the city (the profile location's part before the first comma), pick the one
   option that starts with that city as whole words; none or several → left for the user.
5. **Amended 2026-12-06 (Phase 2, found in the code):** on Lever, profile values never reach the employer's own
   questions (`cards[...]` fields, labels over 32 characters or with "?"), so §1.1's "university goes into High
   School Name" cannot happen on Palantir; the high-school guard stays as a safety net for short labels elsewhere.
   Instead, Palantir's university and graduation-year questions were never filled at all. Fix: only the school and
   graduation-year rules may take an employer question, only when it is a dropdown (the pick is one of its options or
   nothing) and its wording is "which university / college" or "graduation year" / "year of graduation". Lever's
   question text (a div, not a label) is added to the matching text for this. "Expected graduation" and "when do you
   graduate" are not matched: they ask for a date (Cloudflare lists months), not a year.
6. Every rule is checked against the saved fixtures (`lever-1.html` is Palantir; `greenhouse-4.html` and
   `greenhouse-5.html` have "Location (City)") and the synthetic forms; `required-empty.json` changes only where a
   field is now filled.

---

### FR-5 Stricter reuse on every automatic path (approved by the owner, 2026-12-06)
1. A salary, pay, compensation, currency, sponsorship, visa, immigration or right-to-work question (the
   `jurisdiction` wording in `web/src/lib/remember.ts`) is never filled automatically, on any path: planned answers
   (`plan.fields`, plans cached before this rule included), saved answers linked by the plan, saved answers matched
   by question text, profile rules ("Visa city" never gets the user's city) and AI drafts.
2. A Settings default (work authorization, sponsorship, or any default matched to such a question) is neither typed
   nor offered: one global yes or no does not say which country it was meant for. The question stays in Needs you.
3. A saved answer to the same question (with drafting on, also a linked one) is offered in the panel to check and put
   in with one press. Nothing is inserted until the user chooses it.
4. With drafting off only exact matches count: the same normalized question text. Links stored in the plan (Groq's
   `similar` ones and the pipeline's exact ones) are ignored, even as offers. With drafting on, linked answers work as
   before: other questions are typed and marked "similar, please check"; salary and right-to-work ones are offered.
5. Unchanged: safe exact prefill (contact fields, planned answers to other questions, saved answers to the same
   question), the essay and equal-opportunity rules, and the user clicks Submit (constitution 1.5).
6. Not changed: the pipeline (`jobs/apply/base.py`) still records Settings answers to these questions in new plans;
   the fill ignores them (rule 1), so old and new plans behave the same.
7. **Amended 2026-12-06 (review of revision 2):** a plan can be older than the form, and the same field name can then
   ask another question. Every plan-backed write (planned value, cached draft, plan-linked saved answer) first reads
   the question the page shows now, as the answer panel reads it (`readAll`: legends, Lever and Ashby group labels,
   `aria-labelledby`, `aria-label`, placeholder). It writes only when that question equals the cached label after
   `normalizeQuestion` and neither is sensitive (rule 1). A changed question is neither typed nor offered; a question
   that cannot be read is left for the user. The wording list covers common pay and work-eligibility phrasings
   ("eligible to work", "legally able to work", "right-to-work", citizenship, green card, H-1B, remuneration, wage,
   hourly rate, OTE), with spaces matching hyphens and underscores.
8. **Amended 2026-12-06 (follow-up to #170, found in an offline review of the merged tree):** the wording list also
   covers amounts without the word salary ("desired annual gross amount (€)", net or yearly amounts, total package,
   currency symbols and ISO codes) and employment-right phrasings ("legal right to take employment", "entitled to
   take up employment", "eligible for employment", legal status, work rights, residence permit, settled status, leave
   to remain, Blue Card). The page's question is clipped to 300 characters for the panel; plan-backed writes now
   compare and classify the whole question, and a field whose clipped-off part is sensitive is marked `sensitive`
   and treated as review-only on every path. The list stays a keyword heuristic.

## 4. Constitution & Invariant Checks

- [x] Respects database pooler requirements: no new connection path; the web app uses the user's Supabase session
      with RLS; no connection held during the Groq call.
- [x] Respects zero-disk file storage: CV text read from the in-memory buffer, as Redraft does.
- [x] Respects scraper/API rate limits & concurrency pools: no new ATS requests; at most one Groq call per fill
      session, so at most `DAILY_CAP` (5) extra calls per user per day; no retries.
- [x] Respects ATS submission safety gate: AI answers reach the form only after the user confirms them; saved answers
      are typed into a form the user reviews; the user clicks Submit; Applied only from the confirmation page.
- [x] Personal data: EEO never sent or saved; saved answers never sent to Groq; nothing answer-shaped logged.

---

## 5. Acceptance Criteria

### 5.1 Behaviour (tests, no live calls)
1. No Groq request is made by starting a fill; one is made when the button is pressed (drafts on, PDF CV, key set);
   a second request for the same session is refused; with drafts off, no CV text, or no key, the button is not shown
   and a direct request is refused without calling Groq.
2. The request holds only the FR-1.4 data: no EEO field, no email or phone, no saved answer, no job description, no
   `open_ended` entry, no checkbox; at most 25 fields; total size within the cap.
3. Reply handling: an option not among the field's options, a text over its limit, or "skip" gives no suggestion;
   a valid reply gives a suggestion on the right field; an unreadable reply gives none; a 429 or timeout gives
   none and the session stays open.
4. A suggestion writes nothing to the form until confirmed (fake page: no write call before confirm).
5. A panel write that the form kept saves the answer under the normalized label; with the switch off, or for EEO,
   file, checkbox, `open_ended` and standard-profile fields, nothing is saved; a write the form did not keep saves
   nothing; a save failure still reports the write as done.
6. Database: a user can add a row only for themselves, not beyond 200 rows, not over the column limits; another
   user's rows stay invisible.
7. Fill-time memory: on a Lever and an Ashby fixture, a field whose label matches a saved question is filled (text,
   select by option, search by exact option); a non-matching option leaves it for the user; EEO fields are never
   filled from memory.
8. Rule fixes on fixtures: with a full education profile, `lever-1.html`'s "High School Name" and "Year of High
   School Graduation" stay empty while its university and intended-graduation-year fields fill from the profile;
   "Location (City)" in `greenhouse-4.html` picks the single option for the profile's city; two candidate options
   pick none.
9. The submit trap stays clean over every new fill and write path.
10. FR-5, in Chromium on synthetic forms: two postings in different countries with the same sponsorship wording and a
    plan holding Settings answers get no right-to-work or salary answer, typed or offered, while a planned LinkedIn
    answer is typed; saved answers to those questions are offered only; with drafting off, `similar` links are
    neither typed nor offered and exact text still fills; with drafting on, salary and right-to-work links are
    offered only; nothing is submitted.
11. FR-5.7, in Chromium on a synthetic form: a cached plan whose field names now ask other questions (text, dropdown,
    radios with a legend, an `aria-label` field, an unlabelled field, a draft, a plan-linked saved answer) types and
    offers nothing for them, while unchanged planned, drafted and saved answers still fill; an unchanged "eligible to
    work" question gets no planned answer; nothing is submitted.
12. FR-5.8, in Chromium on synthetic forms: "What is your desired annual gross amount (€)?" and "Do you have the legal
    right to take employment in the UK?" are only offered, by direct and by cached-plan reuse, while Notice period and
    contact fields fill; a long question whose sensitive clause comes after the clip gets no planned or saved answer,
    while a long unchanged non-sensitive question keeps its planned answer and draft; nothing is submitted.

### 5.2 Live check (owner's go-ahead per run; staging; nothing submitted)
- The pilot's Stripe and Palantir postings with the owner's real CV: record Needs you count before and after
  suggestions, how many suggestions were right, wrong or skipped, and Groq tokens used for the call.
- Answer three panel questions, start a second fill on another posting that asks them, and check they fill.

### 5.3 Tests and quality
- `cd web && npm test`, `npm run check`, `npm run build`; Svelte autofixer on changed components.
- Fixture tests in `web/tests/fill-fixtures.test.mjs`; Groq faked through the injected `fetch`.
- Schema change applied to staging only with the owner's go-ahead (`python -m scripts.apply_schema --staging`).
- Repo gates: `ruff check .`, `ruff format --check .`, `mypy models.py config.py scrapers/`, `python -m pytest tests/`.

### 5.4 Open questions
None. Resolved 2026-12-06 by the owner (see §2 decisions): limits accepted, suggestions behind a button,
"Remember this answer" off by default for long text.
