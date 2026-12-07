# Agent evals (offline)

A small, offline regression suite for one AI action: **"Suggest answers from my CV"**, the `remoteSuggest` action in
`web/src/routes/(app)/inbox/+page.server.ts` (#218). It checks that the action keeps doing the same observable things
when the code around the model changes. It does not measure how good the model's answers are.

## Run it

From `web/`:

```sh
node --test --test-name-pattern="^eval: " tests/remote-suggest.test.mjs   # the evals only
node --test tests/remote-suggest.test.mjs                                 # the evals and the other suggestion tests
npm test                                                                  # every web test
```

**CI default:** CI's `web-test` job (`.github/workflows/ci.yml`) already runs `npm test`, which includes this file, so
the evals run whenever that job runs, with no extra setup or secrets.

## What one eval is

Each scenario in `web/tests/fixtures/remote-suggest-evals.json` has a stable `name` and fixed synthetic inputs: one CV
text, user, page URL, named forms (`standard`, `nothing_to_ask`) and a model reply (or model error). These are written
for the test and come from no real person, form or provider. Each scenario lists one or more presses of the button; a
press reads the form named by its `form` (default `standard`). For each press the runner in
`web/tests/remote-suggest.test.mjs` invokes the real server action with a synthetic POST Request (no HTTP) and checks:

1. **Outcome:** a success must match `{ "remote": { "suggestions": [...] } }` exactly. A refusal (`{ "status": 403 }`
   in the JSON) must have that status and a non-empty message for the user. The wording is not pinned, so changing
   the copy does not break the evals.
2. **Trace:** the ordered calls the code made at the mock boundaries: `browser.connect`, `form.read`,
   `browser.disconnect`, `cv.download`, `cv.text`, `model.call`, and `form.write`, which must never appear. The fakes
   record these when the real code calls them, so nobody writes the trace by hand. For example, the browser must be
   disconnected before the CV is read or the model is called, and a refused press must not touch the CV.
3. **No side effects:** the fake Supabase records any insert, update, upsert, delete or upload, and must record none.
   The form-write fake adds `form.write` to the trace before it throws, so a write is caught even if the action
   swallows the error.

Covered:
- **Success:** a normalized result.
- **Refused first:** opt-out and wrong-owner refusals before any browser, CV or model call.
- **Bad replies:** a malformed reply, and answers outside a field's options.
- **Model 429:** the session's one call is used up, and a same-session retry is refused before the form, CV or model.
- **Nothing to ask, then ask:** a form with nothing to ask reads no CV, calls no model and keeps the call, so the same
  session can then ask about the standard form.

To add a case, add a scenario to the JSON with a new session id (ids are used once per test run) and a unique name.

## Code-based checks, not model-graded

Every check here is a deterministic code assertion on fixed outputs, with no model in the loop. That makes the suite
fast, free and stable enough to run in CI. The cost is that it cannot tell whether a real model gives good
suggestions. That needs a separate, model- or human-graded evaluation with real model calls, which this suite does not do.

## Non-goals

No real network, model, browser provider, Supabase or employer forms. No experimental or hosted eval services. No
changes to product code or CI configuration.

## Sources

- Anthropic, *Demystifying evals for AI agents*: https://www.anthropic.com/research/demystifying-evals-for-ai-agents
  (tasks with fixed inputs and graders; code-based graders where possible; checking the outcome and the transcript).
- Google ADK, *Evaluate*: https://adk.dev/evaluate/ (eval sets of named cases; checking the tool-call trajectory and
  the final response).
- LangChain, *Common questions about agent evals*: https://www.langchain.com/blog/common-questions-about-agent-evals
  (datasets of scenarios; trajectory and final-output evaluation; deterministic checks before LLM-as-judge).
