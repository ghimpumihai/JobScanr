<script lang="ts">
  // The answer panel of Fill it for me (remote-fill-answer-panel): the employer's form fields as read back from the
  // remote browser, answered here with native inputs (fast, and a phone keyboard works) and typed into the form by
  // the server. Labels and options come from the employer's page: shown as text only, never as HTML.
  // Native <select>, not Select.svelte: it needs a change event and type-to-find over long lists (countries), and a
  // phone's own picker is the easiest way through 250 options.
  // fill-fact-answers: suggestions (from the CV, or a saved answer left to check) are shown in the control but never
  // put in the form until the user presses Use this or changes them; "Remember this answer" saves what the form kept.
  import { untrack, type Snippet } from 'svelte';
  import { rememberable, reviewOnly } from '$lib/remember';
  import type { FormField } from '$lib/server/remoteApply/fill';

  type Value = string | string[];
  type Memory = 'saved' | 'not_saved' | 'full' | 'too_long';
  type Suggestion = { key: string; value: string };
  let {
    fields = $bindable(),
    leftForUser = [],
    similar = [],
    saved = [],
    review = [],
    profileKeys = [],
    drafted = [],
    canSuggest = false,
    answer,
    search,
    suggest,
    drafts,
    onbusy
  }: {
    fields: FormField[];
    /** Questions with no field on the page (file questions, questions the form does not show): answer them in the form. */
    leftForUser?: string[];
    /** Labels filled from a saved answer to a similar question. */
    similar?: string[];
    /** Labels filled from a saved answer to the same question. */
    saved?: string[];
    /** Saved answers left to check, not typed: essays, salary and right-to-work questions. */
    review?: Suggestion[];
    /** Fields filled from the profile: no "Remember this answer" on them. */
    profileKeys?: string[];
    /** Labels of questions with an LLM draft typed in. */
    drafted?: string[];
    /** Whether "Suggest answers from my CV" can work for this user (drafts on, a PDF CV). */
    canSuggest?: boolean;
    /** `query`: for a search field, what was searched for (the form needs it typed again to show the option).
     * `remember`: save the answer to answer memory once the form keeps it. */
    answer: (key: string, value: Value, query?: string, remember?: boolean) => Promise<{ field: FormField; memory?: Memory }>;
    search: (key: string, text: string) => Promise<string[]>;
    suggest?: () => Promise<Suggestion[]>;
    drafts?: Snippet;
    /** Told how many writes are in flight, so the page can hold its polling meanwhile. */
    onbusy?: (pending: number) => void;
  } = $props();

  const empty = (v: Value) => (Array.isArray(v) ? v.length === 0 : v === '');
  // Grouped once, by the fill's result: a field answered here stays where the user found it. Drafts and saved answers
  // to similar questions are filled but need a look, so they are listed here too.
  const needsKeys = new Set(
    fields.filter((f) => (f.required && empty(f.value)) || drafted.includes(f.label) || similar.includes(f.label) || review.some((r) => r.key === f.key)).map((f) => f.key)
  );
  const needs = $derived(fields.filter((f) => needsKeys.has(f.key)));
  const rest = $derived(fields.filter((f) => !needsKeys.has(f.key)));
  const answered = $derived(needs.filter((f) => !empty(f.value)).length);

  type Status = { kind: 'saving' | 'ok' | 'warn' | 'error'; text: string };
  let status = $state<Record<string, Status>>({});
  let edits = $state<Record<string, Value>>({}); // what the user has typed or picked, until the form takes it
  let found = $state<Record<string, { query: string; options: string[] }>>({}); // a search field's options
  // Shown in the control until put in the form: from the CV, or a saved answer the user should check first.
  let suggested = $state<Record<string, { value: string; from: 'cv' | 'saved' }>>({});
  for (const r of untrack(() => review)) { // once, from the fill: what the user does next is theirs
    suggested[r.key] = { value: r.value, from: 'saved' };
    edits[r.key] = r.value;
  }
  let remember = $state<Record<string, boolean>>({});
  let suggesting = $state<'idle' | 'busy' | 'done'>('idle');
  let suggestNote = $state('');
  let pending = 0;

  const canRemember = (f: FormField) => rememberable(f) && !profileKeys.includes(f.key) && !drafted.includes(f.label);
  const rememberOn = (f: FormField) => remember[f.key] ?? f.kind !== 'long'; // essays only when asked
  // The same test the server makes before asking (it decides): an unanswered fact question.
  const askable = $derived(needs.some((f) => empty(shown(f)) && rememberable(f) && !reviewOnly(f) && !drafted.includes(f.label)));
  const MEMORY_TEXT: Record<Memory, string> = {
    saved: ' Saved for next time.',
    not_saved: ' Not saved for next time.',
    full: ' Not saved: you have 200 saved answers. Delete some in Settings.',
    too_long: ' Not saved: answers over 1,000 characters are not kept.'
  };

  const shown = (f: FormField): Value => edits[f.key] ?? f.value;
  const same = (a: Value, b: Value) =>
    Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((x) => b.includes(x)) : String(a).trim() === String(b).trim();

  async function put(f: FormField, value: Value, query?: string) {
    edits[f.key] = value;
    if (same(value, f.value)) return void delete status[f.key];
    if (f.kind === 'checks' && !value.length) {
      status[f.key] = { kind: 'warn', text: 'Tick at least one, or untick them in the form.' };
      return;
    }
    status[f.key] = { kind: 'saving', text: 'Putting it in the form…' };
    onbusy?.(++pending);
    try {
      const { field: back, memory } = await answer(f.key, value, query, canRemember(f) && rememberOn(f));
      const i = fields.findIndex((x) => x.key === f.key);
      if (i >= 0) fields[i] = back;
      delete edits[f.key];
      delete suggested[f.key];
      status[f.key] = same(back.value, value) || back.value === '(chosen)'
        ? { kind: 'ok', text: `In the form.${memory ? MEMORY_TEXT[memory] : ''}` }
        : { kind: 'warn', text: 'The form did not keep this. Check it in the form.' };
    } catch (e) {
      status[f.key] = { kind: 'error', text: (e as Error).message };
    } finally {
      onbusy?.(--pending);
    }
  }

  // Empty text lists the options as the form's list opens (a plain Yes / No dropdown); text searches as you would there.
  async function find(f: FormField, text: string) {
    const query = text.trim();
    status[f.key] = { kind: 'saving', text: query ? 'Searching the form…' : 'Opening the list…' };
    onbusy?.(++pending);
    try {
      const options = await search(f.key, query);
      found[f.key] = { query, options };
      status[f.key] = options.length
        ? { kind: 'ok', text: 'Pick one.' }
        : { kind: 'warn', text: query ? 'Nothing found. Try fewer letters.' : 'The list needs a search: type a few letters.' };
    } catch (e) {
      status[f.key] = { kind: 'error', text: (e as Error).message };
    } finally {
      onbusy?.(--pending);
    }
  }

  // One press per form: the server reads the form, asks Groq once, and the answers come back as suggestions here.
  async function suggestNow() {
    if (!suggest || suggesting !== 'idle') return;
    suggesting = 'busy';
    suggestNote = 'Looking in your CV…';
    onbusy?.(++pending);
    try {
      let count = 0;
      for (const s of await suggest()) {
        const f = fields.find((x) => x.key === s.key);
        if (!f || !empty(f.value) || s.key in edits) continue; // never over something already answered or typed
        edits[s.key] = s.value;
        suggested[s.key] = { value: s.value, from: 'cv' };
        count += 1;
      }
      suggestNote = count
        ? `${count} suggested from your CV. Check each one, then press Use this.`
        : 'No suggestions this time. Answer these yourself.';
    } catch (e) {
      suggestNote = (e as Error).message;
    } finally {
      suggesting = 'done';
      onbusy?.(--pending);
    }
  }

  async function pick(f: FormField, option: string) {
    const { query } = found[f.key];
    delete found[f.key];
    await put(f, option, query);
  }

  const id = (f: FormField) => `af${fields.indexOf(f)}`;
  const toggle = (list: Value, option: string, on: boolean) => {
    const set = new Set(Array.isArray(list) ? list : []);
    if (on) set.add(option);
    else set.delete(option);
    return [...set];
  };
</script>

{#snippet control(f: FormField)}
  {@const v = shown(f)}
  {@const fid = id(f)}
  <div class="af" class:need={f.required && empty(v)}>
    {#if f.kind === 'radio' || f.kind === 'checks'}
      <fieldset>
        <legend class="aq">{f.label}{#if f.required}{" "}<span class="req">Required</span>{/if}</legend>
        {#each f.options ?? [] as o, i (i)}
          <label class="choice">
            {#if f.kind === 'radio'}
              <input type="radio" name={fid} value={o} checked={v === o} onchange={() => put(f, o)} />
            {:else}
              <input type="checkbox" value={o} checked={Array.isArray(v) && v.includes(o)} onchange={(e) => put(f, toggle(v, o, e.currentTarget.checked))} />
            {/if}
            <span>{o}</span>
          </label>
        {/each}
      </fieldset>
    {:else if f.kind === 'checkbox'}
      <label class="choice">
        <input type="checkbox" checked={v === 'yes'} onchange={(e) => put(f, e.currentTarget.checked ? 'yes' : '')} />
        <span class="aq">{f.label}{#if f.required}{" "}<span class="req">Required</span>{/if}</span>
      </label>
    {:else}
      <label class="aq" for={fid}>{f.label}{#if f.required}{" "}<span class="req">Required</span>{/if}</label>
      {#if f.kind === 'select'}
        <select id={fid} class="input" value={v} onchange={(e) => put(f, e.currentTarget.value)}>
          <option value="" disabled>Choose…</option>
          {#each f.options ?? [] as o, i (i)}<option value={o}>{o}</option>{/each}
        </select>
      {:else if f.kind === 'long'}
        <textarea id={fid} class="input" rows="4" maxlength="5000" value={v} onchange={(e) => put(f, e.currentTarget.value)}></textarea>
      {:else if f.kind === 'search'}
        <form class="find" onsubmit={(e) => (e.preventDefault(), find(f, new FormData(e.currentTarget).get('q')?.toString() ?? ''))}>
          <input id={fid} name="q" class="input" value={v} autocomplete="off" placeholder="Type to search, or Find for all" />
          <button class="btn sm" type="submit">Find</button>
        </form>
        {#if found[f.key]?.options.length}
          <ul class="found" aria-label="Options for {f.label}">
            {#each found[f.key].options as o, i (i)}<li><button class="btn sm" type="button" onclick={() => pick(f, o)}>{o}</button></li>{/each}
          </ul>
        {/if}
      {:else if f.kind === 'file'}
        <p id={fid} class="hnote">{v ? 'Attached.' : 'Add this file in the form on a computer.'}</p>
      {:else}
        <input id={fid} class="input" value={v} maxlength="5000" onchange={(e) => put(f, e.currentTarget.value)} />
      {/if}
    {/if}
    {#if suggested[f.key] && same(shown(f), suggested[f.key].value)}
      <div class="sug">
        <p class="hnote">
          {#if suggested[f.key].from === 'cv'}Suggested from your CV — check it.{:else}Your saved answer — check it fits this employer{f.kind === 'long' ? '' : ' (currency, country)'}.{/if}
          {#if f.kind === 'search'} Press Find, then pick the right option.{/if}
        </p>
        {#if f.kind !== 'search'}
          <button class="btn sm" type="button" aria-label="Use this answer for {f.label}" onclick={() => put(f, suggested[f.key].value)}>Use this</button>
        {/if}
      </div>
    {/if}
    {#if similar.includes(f.label)}<p class="hnote">From your saved answer to a similar question. Check it fits.</p>{/if}
    {#if saved.includes(f.label)}<p class="hnote">From your saved answers.</p>{/if}
    {#if canRemember(f)}
      <label class="choice keep">
        <input type="checkbox" checked={rememberOn(f)} aria-label="Remember this answer to {f.label}" onchange={(e) => (remember[f.key] = e.currentTarget.checked)} />
        <span aria-hidden="true">Remember this answer</span>
      </label>
    {/if}
    {#if drafted.includes(f.label)}<p class="hnote">Drafted from your CV. Edit it here, or Redraft it below.</p>{/if}
    <p class="ast {status[f.key]?.kind ?? ''}" role="status">{status[f.key]?.text ?? ''}</p>
  </div>
{/snippet}

{#if needs.length || leftForUser.length}
  <section class="hcard" aria-labelledby="needs-head">
    <div class="row-head">
      <h2 id="needs-head" class="hhead"><span class="dot amber" aria-hidden="true"></span>Needs you</h2>
      {#if needs.length}<span class="count">{answered} of {needs.length}</span>{/if}
    </div>
    {#if canSuggest && suggest && (askable || suggesting !== 'idle')}
      <div class="suggest">
        {#if suggesting !== 'done'}
          <button class="btn sm" type="button" onclick={suggestNow} disabled={suggesting === 'busy'} aria-busy={suggesting === 'busy'}>
            {#if suggesting === 'busy'}<span class="spin" aria-hidden="true"></span>{/if}
            <span>{suggesting === 'busy' ? 'Looking in your CV…' : 'Suggest answers from my CV'}</span>
          </button>
        {/if}
        <p class="hnote" role="status">{suggesting === 'idle' ? 'Sends these questions and your CV to Groq once. You check every answer.' : suggestNote}</p>
      </div>
    {/if}
    {#each needs as f (f.key)}{@render control(f)}{/each}
    {#if leftForUser.length}
      <p class="hnote">Answer these in the form:</p>
      <ul class="todo">
        {#each leftForUser as label, i (i)}<li><span>{label}</span></li>{/each}
      </ul>
    {/if}
  </section>
{/if}

{@render drafts?.()}

{#if rest.length}
  <details class="hcard">
    <summary class="hhead">Filled for you · {rest.filter((f) => !empty(f.value)).length} of {rest.length} <span class="hnote">(tap to check or change)</span></summary>
    {#each rest as f (f.key)}{@render control(f)}{/each}
  </details>
{/if}

<style>
  .row-head { display: flex; justify-content: space-between; align-items: baseline; gap: 12px; }
  .count { font-size: 14px; font-weight: 800; }
  .af { display: flex; flex-direction: column; gap: 8px; padding-top: 12px; border-top: 1px solid #1d2026; }
  .af.need .aq::before { content: ''; display: inline-block; width: 6px; height: 6px; margin: 0 8px 2px 0; border-radius: 50%; background: #f5b84a; }
  .aq .req { margin-left: 4px; }
  .aq { font-size: 14px; font-weight: 700; line-height: 1.4; color: #ffffff; padding: 0; }
  fieldset { margin: 0; padding: 0; border: 0; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  legend { margin-bottom: 4px; }
  .choice { display: flex; align-items: flex-start; gap: 10px; min-height: 36px; padding: 6px 0; font-size: 14px; line-height: 1.4; color: #e6e9ef; cursor: pointer; }
  .choice input { width: 18px; height: 18px; margin: 1px 0 0; flex: none; accent-color: #3ddc97; }
  .input { width: 100%; }
  select.input { appearance: auto; }
  textarea.input { min-height: 96px; font-size: 14px; }
  .find { display: flex; gap: 8px; }
  .find .input { flex: 1; min-width: 0; }
  .find .btn { min-height: 44px; }
  .found { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 6px; }
  .found .btn { width: 100%; justify-content: flex-start; white-space: normal; text-align: left; line-height: 1.3; padding: 8px 12px; }
  .suggest { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; }
  .sug { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; }
  .sug .hnote { margin: 0; flex: 1 1 200px; }
  .keep { min-height: 32px; padding: 2px 0; font-size: 13px; color: #9aa3b2; }
  .ast { margin: 0; min-height: 0; font-size: 13px; line-height: 1.4; color: #9aa3b2; }
  .ast:empty { position: absolute; } /* out of the layout, but still a live region that announces the next status */
  .ast.ok { color: #3ddc97; }
  .ast.warn { color: #f5b84a; }
  .ast.error { color: #ff7a7a; }
  summary { cursor: pointer; list-style: revert; flex-wrap: wrap; }
  details[open] summary { margin-bottom: 2px; }
</style>
