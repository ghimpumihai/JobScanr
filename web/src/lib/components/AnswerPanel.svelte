<script lang="ts">
  // The answer panel of Fill it for me (remote-fill-answer-panel): the employer's form fields as read back from the
  // remote browser, answered here with native inputs (fast, and a phone keyboard works) and typed into the form by
  // the server. Labels and options come from the employer's page: shown as text only, never as HTML.
  // Native <select>, not Select.svelte: it needs a change event and type-to-find over long lists (countries), and a
  // phone's own picker is the easiest way through 250 options.
  import type { Snippet } from 'svelte';
  import type { FormField } from '$lib/server/remoteApply/fill';

  type Value = string | string[];
  let {
    fields = $bindable(),
    leftForUser = [],
    similar = [],
    drafted = [],
    answer,
    search,
    drafts,
    onbusy
  }: {
    fields: FormField[];
    /** Questions with no field on the page (file questions, questions the form does not show): answer them in the form. */
    leftForUser?: string[];
    /** Labels filled from a saved answer to a similar question. */
    similar?: string[];
    /** Labels of questions with an LLM draft typed in. */
    drafted?: string[];
    /** `query`: for a search field, what was searched for (the form needs it typed again to show the option). */
    answer: (key: string, value: Value, query?: string) => Promise<FormField>;
    search: (key: string, text: string) => Promise<string[]>;
    drafts?: Snippet;
    /** Told how many writes are in flight, so the page can hold its polling meanwhile. */
    onbusy?: (pending: number) => void;
  } = $props();

  const empty = (v: Value) => (Array.isArray(v) ? v.length === 0 : v === '');
  // Grouped once, by the fill's result: a field answered here stays where the user found it. Drafts and saved answers
  // to similar questions are filled but need a look, so they are listed here too.
  const needsKeys = new Set(fields.filter((f) => (f.required && empty(f.value)) || drafted.includes(f.label) || similar.includes(f.label)).map((f) => f.key));
  const needs = $derived(fields.filter((f) => needsKeys.has(f.key)));
  const rest = $derived(fields.filter((f) => !needsKeys.has(f.key)));
  const answered = $derived(needs.filter((f) => !empty(f.value)).length);

  type Status = { kind: 'saving' | 'ok' | 'warn' | 'error'; text: string };
  let status = $state<Record<string, Status>>({});
  let edits = $state<Record<string, Value>>({}); // what the user has typed or picked, until the form takes it
  let found = $state<Record<string, { query: string; options: string[] }>>({}); // a search field's options
  let pending = 0;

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
      const back = await answer(f.key, value, query);
      const i = fields.findIndex((x) => x.key === f.key);
      if (i >= 0) fields[i] = back;
      delete edits[f.key];
      status[f.key] = same(back.value, value) || back.value === '(chosen)'
        ? { kind: 'ok', text: 'In the form.' }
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
    {#if similar.includes(f.label)}<p class="hnote">From your saved answer to a similar question. Check it fits.</p>{/if}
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
  .ast { margin: 0; min-height: 0; font-size: 13px; line-height: 1.4; color: #9aa3b2; }
  .ast:empty { position: absolute; } /* out of the layout, but still a live region that announces the next status */
  .ast.ok { color: #3ddc97; }
  .ast.warn { color: #f5b84a; }
  .ast.error { color: #ff7a7a; }
  summary { cursor: pointer; list-style: revert; flex-wrap: wrap; }
  details[open] summary { margin-bottom: 2px; }
</style>
