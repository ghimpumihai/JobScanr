<script lang="ts">
  // Settings in sections (#141). The open section lives in the URL (?section=), so links and refresh keep it.
  import { deserialize } from '$app/forms';
  import { beforeNavigate, goto, invalidateAll } from '$app/navigation';
  import { page } from '$app/state';
  import { EEO_FIELDS } from '$lib/eeo';
  import Select from '$lib/components/Select.svelte';
  import DetailsFields from './DetailsFields.svelte';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();

  const ALL_SENIORITY_LEVELS = [
    'Internship / Working Student',
    'Graduate / New Grad',
    'Entry Level (0-1 yrs)',
    'Junior (1-2 yrs)',
    'Associate (2-3 yrs)',
    'Mid-Level (3-5 yrs)',
    'Senior (5-8 yrs)',
    'Lead / Principal (8+ yrs)'
  ];
  const EEO_LABELS: Record<keyof typeof EEO_FIELDS, string> = {
    gender: 'Gender',
    race: 'Race or ethnicity',
    veteran: 'Veteran status',
    disability: 'Disability'
  };

  type Section = 'search' | 'details' | 'eeo' | 'matching' | 'answers' | 'drafts' | 'account';
  const IDS: Section[] = ['search', 'details', 'eeo', 'matching', 'answers', 'drafts', 'account'];
  const section = $derived<Section>(IDS.find((s) => s === page.url.searchParams.get('section')) ?? 'search');

  // Form fields: seeded once, so a save never overwrites edits in progress with what the server echoes back.
  // svelte-ignore state_referenced_locally
  const profile = data.profile;
  let levels = $state<string[]>([...(profile?.seniority_levels ?? [])]);
  let locations = $state<string[]>([...(profile?.preferred_locations ?? [])]);
  let titles = $state<string[]>([...(profile?.target_keywords ?? [])]);
  let skips = $state<string[]>([...(profile?.excluded_keywords ?? [])]);
  let skipsRevision = $state(0);
  let savedSkipsRevision = $state(0);
  let mode = $state(profile?.auto_apply_mode === 'disabled' ? 'disabled' : 'approval_required');
  let drafts = $state(profile?.llm_drafts_enabled ?? false);
  let eeo = $state<Record<string, string>>({
    gender: profile?.eeo?.gender ?? 'prefer_not',
    race: profile?.eeo?.race ?? 'prefer_not',
    veteran: profile?.eeo?.veteran ?? 'prefer_not',
    disability: profile?.eeo?.disability ?? 'prefer_not'
  });
  const defaultsShown = $derived(data.profile?.defaults_shown ?? []);
  const openAnswers = $derived((data.answers ?? []).filter((a) => !a.answer?.trim()).length);
  const savedMode = $derived(data.profile?.auto_apply_mode === 'disabled' ? 'disabled' : 'approval_required');

  const sections = $derived<{ id: Section; label: string; note?: string; warn?: boolean }[]>([
    { id: 'search', label: 'What to look for' },
    { id: 'details', label: 'Your details' },
    { id: 'eeo', label: 'Equal opportunity', note: 'Optional' },
    { id: 'matching', label: 'Daily matching', note: savedMode === 'disabled' ? 'Paused' : 'On', warn: savedMode === 'disabled' },
    { id: 'answers', label: 'Saved answers', note: openAnswers ? `${openAnswers} open` : undefined },
    { id: 'drafts', label: 'Drafted answers', note: data.profile?.llm_drafts_enabled ? 'On' : 'Off' },
    { id: 'account', label: 'Account' }
  ]);

  // ---------- unsaved changes ----------
  let dirty = $state(false);
  // Native fields reach this through the panel's oninput; the custom dropdowns, which fire no input event, call it
  // through onvaluechange (#180).
  const markDirty = () => (dirty = true);
  const LEAVE = 'You have unsaved changes in this section. Leave without saving?';
  function pick(id: Section) {
    if (id === section || detailsSaving) return;
    if (dirty && !confirm(LEAVE)) return;
    dirty = false;
    msg = null;
    goto(`/settings?section=${id}`, { reset: false, replace: true });
  }
  beforeNavigate((nav) => {
    if (dirty && nav.to?.url.pathname !== '/settings' && !confirm(LEAVE)) nav.cancel();
  });

  // ---------- saving: Saving… → Saved, the button keeps its size ----------
  let saving = $state<string | null>(null);
  // Until a Details save has reloaded the page data, reopening Details would mount its fields from the old profile
  // (#196), so the other tabs are disabled meanwhile. Saves in other sections lock nothing.
  const detailsSaving = $derived(saving === 'details');
  let saved = $state<string | null>(null);
  let msg = $state<{ text: string; error: boolean; key: string } | null>(null);
  const answerKey = /^[ad]\d+$/; // a<id> saves, d<id> clears: their errors show under that answer, not at the page end
  let savedTimer: ReturnType<typeof setTimeout>;

  async function post(action: string, body: FormData) {
    const res = await fetch(`/settings?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
    return deserialize(await res.text());
  }

  /** Posts the form to each action in turn; stops at the first failure. */
  async function save(key: string, actions: string[], body: FormData) {
    if (saving) return;
    const submittedSkipsRevision = skipsRevision;
    saving = key;
    saved = null;
    msg = null;
    try {
      for (const action of actions) {
        const result = await post(action, body);
        if (result.type !== 'success') {
          const error = result.type === 'failure' ? String(result.data?.error ?? '') : '';
          msg = { text: error || 'The request failed. Check your connection and try again.', error: true, key };
          return;
        }
        msg = { text: String(result.data?.message ?? 'Saved.'), error: false, key };
      }
      if (key === 'search') savedSkipsRevision = submittedSkipsRevision;
      dirty = key === 'search' && skipsRevision !== submittedSkipsRevision;
      saved = dirty ? null : key;
      if (dirty) msg = { text: 'Saved. Your newer edits still need saving.', error: false, key };
      clearTimeout(savedTimer);
      savedTimer = setTimeout(() => (saved = null), 2000);
      await invalidateAll();
    } catch {
      msg = { text: 'The request failed. Check your connection and try again.', error: true, key };
    } finally {
      saving = null;
    }
  }
  function submitForm(key: string, ...actions: string[]) {
    return (e: SubmitEvent) => {
      e.preventDefault();
      void save(key, actions, new FormData(e.currentTarget as HTMLFormElement));
    };
  }
  function saveFields(key: string, action: string, fields: Record<string, string>) {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.set(k, v);
    void save(key, [action], body);
  }

  // ---------- tag lists ----------
  let newItem = $state<Record<string, string>>({ loc: '', kw: '', ex: '' });
  function addTo(list: string[], key: string): string[] {
    const v = newItem[key].trim();
    newItem[key] = '';
    dirty = true;
    return v && !list.some((x) => x.toLowerCase() === v.toLowerCase()) ? [...list, v] : list;
  }

  function editSkips(next: string[]) {
    if (next === skips) return; // A blank or duplicate addition changes nothing.
    skips = next;
    skipsRevision++;
    dirty = true;
  }

  // ---------- CV ----------
  let cvInput = $state<HTMLInputElement>();
  let cvForm = $state<HTMLFormElement>();
  let dragging = $state(false);
  function dropCv(e: DragEvent) {
    e.preventDefault();
    dragging = false;
    if (!e.dataTransfer?.files.length || !cvInput) return;
    cvInput.files = e.dataTransfer.files;
    cvForm?.requestSubmit();
  }
  const kb = (n?: number) => (n ? ` · ${n} KB` : '');
</script>

<svelte:head><title>Settings · JobScanr</title></svelte:head>

{#snippet saveButton(key: string, label: string, sm = false)}
  <button class="btn btn-white save" class:sm class:is-saving={saving === key} class:is-saved={saved === key} type="submit" disabled={data.loadError}>
    {#if saving === key}
      <span class="spin dark" aria-hidden="true"></span><span>Saving…</span>
    {:else if saved === key}
      <svg class="tick" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg><span>Saved</span>
    {:else}<span>{label}</span>{/if}
  </button>
{/snippet}

{#snippet tagList(list: string[], remove: (v: string) => void)}
  {#if list.length}
    <div class="tags">
      {#each list as item (item)}
        <span class="tag">
          {item}
          <button type="button" aria-label="Remove {item}" onclick={() => remove(item)}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"></path></svg>
          </button>
        </span>
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet adder(key: string, id: string, placeholder: string, add: () => void)}
  <div style="display: flex; gap: 8px; max-width: 440px">
    <input {id} class="input" {placeholder} maxlength="60" bind:value={newItem[key]} onkeydown={(e) => e.key === 'Enter' && (e.preventDefault(), add())} />
    <button class="btn" type="button" onclick={add}>Add</button>
  </div>
{/snippet}

<main class="smain">
  <div style="flex: 1 1 100%"><h1 class="title">Settings</h1></div>

  <div class="secs" role="tablist" aria-label="Settings sections">
    {#each sections as s (s.id)}
      <button class="sec" type="button" role="tab" aria-selected={s.id === section} disabled={detailsSaving && s.id !== section} onclick={() => pick(s.id)}>
        <span>{s.label}</span>
        {#if s.note}<span style="font-size: 12px; color: {s.warn ? '#ff7a7a' : '#9aa3b2'}">{s.note}</span>{/if}
      </button>
    {/each}
  </div>

  <div class="panel" role="tabpanel" tabindex="-1" aria-label={sections.find((s) => s.id === section)?.label} oninput={markDirty}>
    {#if data.loadError}
      <div class="alert" role="alert" style="margin-bottom: 20px">Could not load your settings. Saving is off so nothing gets overwritten. Please reload.</div>
    {/if}

    {#key section}
      <div class="enter">
        {#if section === 'search'}
          <h2>What to look for</h2>
          <p class="panel-lead">Every morning’s scan keeps only the roles that pass these filters, across 3,600+ company job boards.</p>
          <form onsubmit={submitForm('search', 'savePreferences')} style="margin-top: 20px">
            <input type="hidden" name="seniorityLevels" value={JSON.stringify(levels)} />
            <input type="hidden" name="locations" value={JSON.stringify(locations)} />
            <input type="hidden" name="targetKeywords" value={JSON.stringify(titles)} />
            <input type="hidden" name="excludedKeywords" value={JSON.stringify(skips)} disabled={skipsRevision === savedSkipsRevision} />
            <div class="block">
              <span class="lbl">Seniority</span>
              {#if defaultsShown.includes('levels')}<p class="help">Showing our defaults because you haven’t set your own. Edit them and save to make them yours.</p>{/if}
              <div class="pills">
                {#each ALL_SENIORITY_LEVELS as level (level)}
                  <button
                    class="pill"
                    type="button"
                    aria-pressed={levels.includes(level)}
                    onclick={() => ((levels = levels.includes(level) ? levels.filter((l) => l !== level) : [...levels, level]), (dirty = true))}
                  >{level}</button>
                {/each}
              </div>
            </div>
            <div class="block">
              <label class="lbl" for="loc">Locations</label>
              {#if defaultsShown.includes('locations')}<p class="help">Showing our defaults because you haven’t set your own. Edit them and save to make them yours.</p>{/if}
              {@render tagList(locations, (v) => ((locations = locations.filter((x) => x !== v)), (dirty = true)))}
              {@render adder('loc', 'loc', 'Add a city, e.g. Zurich', () => (locations = addTo(locations, 'loc')))}
            </div>
            <div class="block">
              <label class="lbl" for="kw">Titles to look for</label>
              <p class="help">Roles whose titles contain these come first.</p>
              {#if defaultsShown.includes('titles')}<p class="help">Showing our defaults because you haven’t set your own. Edit them and save to make them yours.</p>{/if}
              {@render tagList(titles, (v) => ((titles = titles.filter((x) => x !== v)), (dirty = true)))}
              {@render adder('kw', 'kw', 'e.g. Python, Go', () => (titles = addTo(titles, 'kw')))}
            </div>
            <div class="block">
              <label class="lbl" for="ex">Titles to skip</label>
              <p class="help">Roles whose titles contain these never reach your Inbox.</p>
              {#if defaultsShown.includes('excluded_title_keywords') && skipsRevision === savedSkipsRevision}<p class="help">Using our default exclusions. Edit this list and save to set your own.</p>{/if}
              {@render tagList(skips, (v) => editSkips(skips.filter((x) => x !== v)))}
              {@render adder('ex', 'ex', 'e.g. Rust, Staff', () => editSkips(addTo(skips, 'ex')))}
            </div>
            <div style="display: flex; justify-content: flex-end; padding-top: 20px; border-top: 1px solid #1d2026">
              {@render saveButton('search', 'Save search')}
            </div>
          </form>
        {:else if section === 'details'}
          <h2>Your details</h2>
          <p class="panel-lead">Everything an employer gets from you: copy it when you apply, or let Fill it for me type it in.</p>
          <section class="block" style="margin-top: 20px" aria-labelledby="cvHead">
            <h3 id="cvHead" class="lbl" style="margin: 0">CV</h3>
            <p class="help">The exact file you upload is the one employers receive.</p>
            {#if data.profile?.resume_filename}
              <div style="display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 20px; border-radius: 16px; background: #15171c; border: 1px solid #2a2e37">
                <div style="display: flex; gap: 14px; align-items: center; min-width: 0">
                  <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#c9cfda" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l5 5v13H7z"></path><path d="M14 3v5h5"></path></svg>
                  <div style="min-width: 0">
                    <div class="one" style="font-size: 16px; font-weight: 800">{data.profile.resume_filename}</div>
                    <div style="font-size: 14px; color: #9aa3b2">Uploaded {data.profile.resume_uploaded_at ?? ''}{kb(data.profile.resume_size_kb)}</div>
                  </div>
                </div>
                <form method="POST" action="?/downloadCv"><button class="btn" type="submit">Download</button></form>
              </div>
            {/if}
            <form bind:this={cvForm} onsubmit={submitForm('cv', 'uploadCv')} enctype="multipart/form-data">
              <label
                class="drop"
                for="cvfile"
                style={dragging ? 'border-color: #ffffff' : ''}
                ondragover={(e) => (e.preventDefault(), (dragging = true))}
                ondragleave={() => (dragging = false)}
                ondrop={dropCv}
              >
                <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="#c9cfda" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V4M7 9l5-5 5 5"></path><path d="M5 15v4a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-4"></path></svg>
                <span style="font-size: 16px; font-weight: 800; color: #ffffff">
                  {saving === 'cv' ? 'Uploading…' : saved === 'cv' ? 'Uploaded' : data.profile?.resume_filename ? 'Replace your CV' : 'Upload your CV'}
                </span>
                <span class="help" style="max-width: none">Drag a file here, or choose one. PDF, DOCX or DOC, up to 2 MB.</span>
                <span class="btn" aria-hidden="true" style="margin-top: 6px">Choose a file</span>
                <input bind:this={cvInput} id="cvfile" name="cv" class="sr-only" type="file" accept=".pdf,.docx,.doc" onchange={() => cvForm?.requestSubmit()} />
              </label>
            </form>
          </section>

          <form onsubmit={submitForm('details', 'savePreferences', 'saveEducation')}>
            <DetailsFields profile={data.profile} gradYear={data.gradYear} {markDirty} />
            <div style="display: flex; justify-content: flex-end; padding-top: 20px; border-top: 1px solid #1d2026">
              {@render saveButton('details', 'Save details')}
            </div>
          </form>
        {:else if section === 'eeo'}
          <h2>Equal opportunity</h2>
          <p class="panel-lead">
            Many US employers ask these voluntary questions at the end of the form. Fill it for me picks your answer; left at
            “Prefer not to say”, it picks the form’s decline option. These answers are only used to fill forms, and you can clear
            them at any time.
          </p>
          <form onsubmit={submitForm('eeo', 'saveEeo')}>
            <div class="two" style="margin-top: 20px">
              {#each Object.entries(EEO_FIELDS) as [key, options] (key)}
                <label class="field"><span id="lbl-{key}">{EEO_LABELS[key as keyof typeof EEO_FIELDS]}</span>
                  <Select name={key} labelledby="lbl-{key}" onvaluechange={markDirty} bind:value={eeo[key]} {options} />
                </label>
              {/each}
            </div>
            <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 24px; padding-top: 20px; border-top: 1px solid #1d2026">
              <button
                class="btn"
                type="button"
                disabled={data.loadError}
                onclick={() => {
                  for (const k of Object.keys(eeo)) eeo[k] = 'prefer_not';
                  saveFields('eeo-clear', 'clearEeo', {});
                }}
              >{saving === 'eeo-clear' ? 'Clearing…' : saved === 'eeo-clear' ? 'Cleared' : 'Clear all'}</button>
              {@render saveButton('eeo', 'Save answers')}
            </div>
          </form>
        {:else if section === 'matching'}
          <h2>Daily matching</h2>
          <p class="panel-lead">JobScanr finds roles and lines them up. You always apply on the employer’s site.</p>
          <form onsubmit={submitForm('matching', 'saveAutoApply')}>
            <fieldset style="margin: 24px 0 0; padding: 0; border: 0; display: flex; flex-direction: column; gap: 12px">
              <legend class="sr-only">Mode</legend>
              {#each [{ v: 'approval_required', l: 'On', h: 'New matches land in your Inbox each morning and in your email digest.' }, { v: 'disabled', l: 'Paused', h: 'No new matches and no digest until you switch back. Nothing is deleted.' }] as o (o.v)}
                <label style="display: flex; gap: 14px; align-items: flex-start; padding: 18px; border-radius: 16px; border: 1px solid {mode === o.v ? (o.v === 'disabled' ? '#ff7a7a' : '#ffffff') : '#2a2e37'}; background: #15171c; cursor: pointer">
                  <input type="radio" name="autoApplyMode" value={o.v} bind:group={mode} style="margin-top: 4px; accent-color: #ffffff" />
                  <span><span class="lbl">{o.l}</span><span class="help" style="display: block; margin-top: 4px">{o.h}</span></span>
                </label>
              {/each}
            </fieldset>
            <div style="display: flex; justify-content: flex-end; margin-top: 24px">{@render saveButton('matching', 'Save', true)}</div>
          </form>
        {:else if section === 'answers'}
          <h2>Saved answers</h2>
          <p class="panel-lead">
            Questions only you can answer, collected from the forms Fill it for me opens. Answer once; Fill it for me types the
            answer into every form that asks the same question, and you check it before submitting. Salary, visa and
            work-permit answers are only shown for you to check and put in, because currency and country differ between
            jobs. With drafted answers on, answers to questions Groq judged similar are used too. Answers stay in JobScanr.
          </p>
          <div style="margin-top: 20px; display: flex; flex-direction: column">
            {#each data.answers ?? [] as a (a.id)}
              <form class="block" onsubmit={submitForm(`a${a.id}`, 'saveAnswer')}>
                <input type="hidden" name="id" value={a.id} />
                <label class="lbl" for="q{a.id}">
                  {a.question}
                  {#if !a.answer?.trim()}<span style="margin-left: 8px; font-size: 13px; color: #f5b84a">Needs an answer</span>{/if}
                </label>
                <textarea id="q{a.id}" name="answer" class="input" rows="2" maxlength="1000" style="min-height: 72px">{a.answer ?? ''}</textarea>
                {#if msg?.error && (msg.key === `a${a.id}` || msg.key === `d${a.id}`)}
                  <p class="formmsg" role="alert">{msg.text}</p>
                {/if}
                <div class="answer-row" style="display: flex; justify-content: flex-end; gap: 8px">
                  <button class="btn sm" type="button" onclick={() => saveFields(`d${a.id}`, 'deleteAnswer', { id: String(a.id) })}>Delete question</button>
                  {@render saveButton(`a${a.id}`, 'Save', true)}
                </div>
              </form>
            {:else}
              <p class="help">No questions yet. They appear here when a form asks something only you can answer.</p>
            {/each}
          </div>
        {:else if section === 'drafts'}
          <h2>Drafted answers</h2>
          <p class="panel-lead">For Fill it for me on Greenhouse, Lever and Ashby forms. You read, edit and submit every answer yourself.</p>
          <form onsubmit={submitForm('drafts', 'saveDrafts')}>
            <input type="hidden" name="llmDrafts" value={String(drafts)} />
            <label class="switch-row" style="margin-top: 24px">
              <span>
                <span class="lbl">Draft answers to open questions from my CV</span>
                <span class="help" style="display: block; margin-top: 6px">
                  Questions like “Why do you want to join?” get a short draft typed into the form. To write it, your CV text, the job
                  description and any note you add to a draft go to Groq, an AI provider. Drafts can be wrong, so check every one.
                  It also turns on “Suggest answers from my CV” in Fill it for me: when you press it, the form’s unanswered fact
                  questions, your CV text, location and education go to Groq once, and you check every suggestion before it goes
                  in. Saved answers to questions Groq judged similar are used only while this is on. Drafts, redrafts and suggestions
                  share Groq’s free daily allowance. Turning this off stops all of them at once.
                </span>
              </span>
              <input class="switch" type="checkbox" role="switch" bind:checked={drafts} />
            </label>
            <div style="display: flex; justify-content: flex-end; margin-top: 24px">{@render saveButton('drafts', 'Save', true)}</div>
          </form>
        {:else}
          <h2>Account</h2>
          <div style="margin-top: 24px; display: flex; align-items: center; justify-content: space-between; gap: 16px; flex-wrap: wrap; padding: 20px; border-radius: 16px; background: #15171c; border: 1px solid #2a2e37">
            <div>
              <div class="lbl">{data.demo ? 'Demo mode' : 'Signed in with Google'}</div>
              <div class="help">{data.profile?.email ?? ''}</div>
            </div>
            <form method="POST" action="/login?/logout"><button class="btn" type="submit">Sign out</button></form>
          </div>
        {/if}
      </div>
    {/key}
    {#if msg && !(msg.error && answerKey.test(msg.key))}
      <p class={msg.error ? 'formmsg' : 'sr-only'} role={msg.error ? 'alert' : 'status'} style="margin-top: 12px">{msg.text}</p>
    {/if}
  </div>
</main>
