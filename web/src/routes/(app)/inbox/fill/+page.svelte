<script lang="ts">
  // "Fill it for me" (#129, #141): a remote browser fills the employer's form; the user reviews it in the live view
  // and clicks Submit there. JobScanr never submits; Applied is recorded only from the employer's confirmation page.
  import { deserialize } from '$app/forms';
  import { goto } from '$app/navigation';
  import { onMount, tick } from 'svelte';
  import { startUnlessClosed } from '$lib/remoteFillStart';
  import AnswerPanel from '$lib/components/AnswerPanel.svelte';
  import type { FormField } from '$lib/server/remoteApply/fill';
  import type { CheckState } from '$lib/server/remoteApply/session';
  import type { PageData } from './$types';

  let { data }: { data: PageData } = $props();
  const role = $derived(data.role);
  const company = $derived(`${role.company_name}’${role.company_name.endsWith('s') ? '' : 's'}`);
  const PLATFORM: Record<string, string> = { greenhouse: 'Greenhouse', lever: 'Lever', ashby: 'Ashby' };

  type Draft = { label: string; text: string; note: string; busy: boolean; redrafted: boolean; error: string };
  type Open = {
    sessionId: number;
    /** Empty in demo mode: there is no remote browser. */
    liveViewUrl: string;
    leftForUser: string[];
    filled: string[];
    drafts: Draft[];
    captcha: boolean;
    /** The form's fields for the answer panel. */
    fields: FormField[];
    similar: string[];
    /** fill-fact-answers: filled from the same saved question; saved answers left to check; profile-filled keys. */
    saved: string[];
    review: { key: string; value: string }[];
    profileKeys: string[];
    canSuggest: boolean;
    /** Phone: answer first, then review the form and submit. Wider screens show both at once. */
    view: 'answer' | 'review';
  };
  type State =
    | { step: 'starting' }
    | ({ step: 'open' } & Open)
    | { step: 'done'; recorded: boolean }
    | { step: 'error'; title?: string; text: string };

  let ui = $state<State>({ step: 'starting' });
  let progress = $state(0); // the start is one request: the steps advance on a timer and the last waits for it
  const STEPS = $derived([`Opening ${company} form`, 'Typing in your details', 'Attaching your CV', 'Adding saved and drafted answers']);

  async function call(action: string, fields: Record<string, string | string[]>): Promise<any> {
    const body = new FormData();
    for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) body.append(k, one);
    const res = await fetch(`/inbox?/${action}`, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
    const result = deserialize(await res.text());
    if (result.type === 'success') return (result.data as { remote: unknown }).remote;
    if (result.type === 'failure') throw new Error(String(result.data?.error ?? 'Something went wrong.'));
    throw new Error(`The request failed. Apply on ${company} site instead.`);
  }

  // Plain, not $state: only read after an await, to see whether the page was left meanwhile.
  let mounted = true;

  // The remote browser's window is made the size of the view it is shown in, so the live view is not scaled down.
  let browserBox = $state<HTMLDivElement>();
  function viewArea() {
    // A phone's review step: the live view's iframe (app.css .phone-review, under 199 px of bars), less the provider's
    // own address bar, so the whole window shows at 1:1 and nothing under the fold is out of reach.
    if (phone) return { vw: innerWidth - 34, vh: innerHeight - 199 - 36 };
    return { vw: browserBox?.clientWidth || innerWidth - 420, vh: Math.max(520, innerHeight - 220) }; // as .browser iframe
  }

  const opened = (r: any): State => {
    const drafts: Draft[] = (r.drafts ?? []).map((d: { label: string; text: string }) => ({ ...d, note: '', busy: false, redrafted: false, error: '' }));
    return {
      step: 'open',
      sessionId: r.sessionId,
      liveViewUrl: r.liveViewUrl,
      leftForUser: r.leftForUser ?? [],
      filled: r.filled ?? [],
      drafts,
      captcha: false,
      fields: r.fields ?? [],
      similar: r.similar ?? [],
      saved: r.saved ?? [],
      review: r.review ?? [],
      profileKeys: r.profileKeys ?? [],
      canSuggest: Boolean(r.canSuggest),
      view: 'answer'
    };
  };

  async function start() {
    ui = { step: 'starting' };
    progress = 0;
    if (data.demo) return void (ui = opened(DEMO));
    const timer = setInterval(() => (progress = Math.min(progress + 1, STEPS.length - 1)), 6000);
    try {
      const { vw, vh } = viewArea();
      const r = await startUnlessClosed(
        () => call('remoteStart', { id: String(role.id), consent: data.consent, vw: String(Math.round(vw)), vh: String(Math.round(vh)) }),
        (id) => call('remoteEnd', { id: String(id) }),
        () => mounted
      );
      if (!r) return; // the page was left meanwhile; that session is already ended
      ui = opened(r);
    } catch (e) {
      ui = { step: 'error', text: (e as Error).message };
    } finally {
      clearInterval(timer);
    }
  }

  function finish(result: { state: CheckState }) {
    if (!mounted) return;
    if (result.state === 'submitted' || result.state === 'unrecorded') {
      ui = { step: 'done', recorded: result.state === 'submitted' };
    } else if (result.state !== 'open' && ui.step !== 'done') {
      // A late poll or disconnect must not erase the employer confirmation.
      ui = { step: 'error', title: 'The session ended.', text: 'Nothing was recorded; mark the role yourself if you did apply.' };
    }
  }

  // Leaving ends the remote browser now, not at its 13-minute limit (the unmount effect below sends remoteEnd).
  const back = () => goto(`/inbox?role=${role.id}`);

  async function redraft(d: Draft) {
    if (ui.step !== 'open' || d.busy) return;
    d.busy = true;
    d.error = '';
    try {
      const r = await call('remoteRedraft', { id: String(ui.sessionId), label: d.label, note: d.note });
      d.text = r.draft;
      d.redrafted = true;
      // The redraft read the form back: take its values, keeping the panel's own list of fields.
      if (ui.step === 'open' && Array.isArray(r.fields)) {
        const back = new Map((r.fields as FormField[]).map((f) => [f.key, f]));
        ui.fields = ui.fields.map((f) => back.get(f.key) ?? f);
      }
    } catch (e) {
      d.error = (e as Error).message;
    } finally {
      d.busy = false;
    }
  }

  // The answer panel's writes. The live view has no phone keyboard (Browserbase), so on a phone every answer goes
  // through here; on a computer it is simply faster than typing through the stream.
  async function answer(key: string, value: string | string[], query?: string, remember = false) {
    if (ui.step !== 'open') throw new Error('The session has ended.');
    if (data.demo) {
      const f = ui.fields.find((x) => x.key === key)!;
      return { field: { ...f, value }, memory: remember ? ('saved' as const) : undefined };
    }
    const list = Array.isArray(value);
    const r = await call('remoteAnswer', {
      id: String(ui.sessionId),
      key,
      value,
      ...(list ? { list: '1' } : {}),
      ...(query !== undefined ? { query } : {}),
      ...(remember ? { remember: '1' } : {})
    });
    return { field: r.field as FormField, memory: r.memory };
  }
  // "Suggest answers from my CV": once per form; the answers come back for the panel to show, never typed.
  async function suggest(): Promise<{ key: string; value: string }[]> {
    if (ui.step !== 'open') throw new Error('The session has ended.');
    if (data.demo) return [{ key: 'id:country', value: 'United Kingdom' }, { key: 'id:loc', value: 'London' }];
    return (await call('remoteSuggest', { id: String(ui.sessionId) })).suggestions;
  }
  async function search(key: string, text: string): Promise<string[]> {
    if (ui.step !== 'open') throw new Error('The session has ended.');
    if (data.demo) return ['London, UK', 'London, Ontario, Canada', 'Londonderry, UK'].filter((c) => c.toLowerCase().startsWith(text.toLowerCase()));
    return (await call('remoteAnswer', { id: String(ui.sessionId), key, value: text, mode: 'search' })).options;
  }
  // Phone steps: the pressed button disappears, so focus moves to the new step (else it falls to the page body).
  async function show(view: 'answer' | 'review') {
    if (ui.step !== 'open') return;
    ui.view = view;
    await tick();
    scrollTo(0, 0);
    document.querySelector<HTMLElement>(view === 'review' ? '.reviewbar button' : '.helper')?.focus();
  }
  let writing = 0; // plain: read only by the poll below, which skips while a write is in flight

  // Wider than a phone shows the panel beside the live view; a phone switches between the two.
  let phone = $state(false);

  onMount(() => {
    const query = window.matchMedia('(max-width: 760px)');
    phone = query.matches;
    const onChange = () => (phone = query.matches);
    query.addEventListener('change', onChange);
    void start();
    return () => {
      query.removeEventListener('change', onChange);
      mounted = false;
    };
  });

  // Poll every 5 s while the session is open; the server records Applied on the confirmation page. Each poll
  // connects to the same remote browser the live view streams, so it pauses while the tab is hidden or an answer is
  // being written, and checks at once when the tab is shown again.
  $effect(() => {
    if (ui.step !== 'open' || data.demo) return;
    const id = ui.sessionId;
    let busy = false;
    const tick = async () => {
      if (busy || writing || document.hidden) return;
      busy = true;
      try {
        const r = await call('remotePoll', { id: String(id) });
        if (ui.step === 'open' && r.state === 'open') ui.captcha = Boolean(r.captcha);
        else finish(r);
      } catch {
        // A failed poll is retried; the server closes the session after 13 minutes regardless.
      } finally {
        busy = false;
      }
    };
    const timer = setInterval(tick, 5000);
    const onVisible = () => void (document.hidden || tick());
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  });

  // The live view tells its parent when the remote browser goes away.
  $effect(() => {
    if (ui.step !== 'open' || !ui.liveViewUrl) return;
    const origin = new URL(ui.liveViewUrl).origin;
    const onMessage = (e: MessageEvent) => {
      if (e.origin === origin && e.data === 'browserbase-disconnected') {
        const id = (ui as Open).sessionId;
        void call('remoteEnd', { id: String(id) }).then(finish, () => {});
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  });

  // Leaving the page mid-session ends it; keepalive lets the request finish as the page goes away. A reload or a
  // closed tab never unmounts the page, so pagehide ends it too (ending twice changes nothing).
  function endOnLeave() {
    if (ui.step !== 'open' || data.demo) return;
    const body = new FormData();
    body.set('id', String(ui.sessionId));
    void fetch('/inbox?/remoteEnd', { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' }, keepalive: true }).catch(() => {});
  }
  $effect(() => {
    window.addEventListener('pagehide', endOnLeave);
    return () => {
      window.removeEventListener('pagehide', endOnLeave);
      endOnLeave();
    };
  });

  const host = $derived(ui.step === 'open' && ui.liveViewUrl ? new URL(ui.liveViewUrl).host : `${company} form`);

  // Demo mode (no remote browser): sample fields of every kind, so the panel can be tried and checked at 375 px.
  const DEMO = {
    sessionId: 0,
    liveViewUrl: '',
    leftForUser: ['Portfolio sample (a file)'],
    filled: ['CV', 'First Name', 'Email'],
    drafts: [{ label: 'Why do you want to work here?', text: 'I have built payment systems for three years and want to do it at scale.' }],
    similar: [],
    saved: ['How did you hear about us?'],
    review: [{ key: 'name:question_5', value: '60,000 EUR' }],
    profileKeys: ['name:first_name', 'name:email'],
    canSuggest: true,
    fields: [
      { key: 'id:country', label: 'Country', kind: 'select', options: ['Romania', 'Spain', 'United Kingdom'], value: '', required: true },
      { key: 'id:loc', label: 'Location (City)', kind: 'search', value: '', required: true },
      { key: 'name:question_1', label: 'Are you legally authorized to work in the country in which you are applying?', kind: 'radio', options: ['Yes', 'No'], value: '', required: true },
      { key: 'name:question_2[]', label: 'Which offices could you work from?', kind: 'checks', options: ['London', 'Bucharest', 'Remote'], value: [], required: true },
      { key: 'name:question_3', label: 'I agree to the privacy notice', kind: 'checkbox', value: '', required: true },
      { key: 'name:question_4', label: 'Notice period', kind: 'text', value: '', required: true },
      { key: 'name:first_name', label: 'First Name', kind: 'text', value: 'Jane', required: true },
      { key: 'name:email', label: 'Email', kind: 'text', value: 'jane@example.com', required: true },
      { key: 'name:question_5', label: 'Salary expectations', kind: 'text', value: '', required: true },
      { key: 'name:question_7', label: 'How did you hear about us?', kind: 'select', options: ['LinkedIn', 'A friend', 'Other'], value: 'LinkedIn', required: true },
      { key: 'name:question_6', label: 'Why do you want to work here?', kind: 'long', value: 'I have built payment systems for three years and want to do it at scale.', required: true },
      { key: 'name:resume', label: 'Resume/CV', kind: 'file', value: 'yes', required: true }
    ] satisfies FormField[]
  };
</script>

<svelte:head><title>Fill it for me · {role.title} · JobScanr</title></svelte:head>

<section class="fillpane" aria-label="Fill it for me">
  <header class="livebar">
    <button class="btn sm" type="button" aria-label="Back to the role" onclick={back}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"></path></svg>
    </button>
    <div style="min-width: 0; flex: 1">
      <h1 class="one" style="margin: 0; font-size: 20px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.2">{role.title}</h1>
      <div class="one" style="font-size: 14px; color: #9aa3b2">
        {role.company_name}{role.location ? ` · ${role.location}` : ''}{PLATFORM[role.ats_platform] ? ` · via ${PLATFORM[role.ats_platform]}` : ''}
      </div>
    </div>
    {#if ui.step !== 'open'}
      <span class="status-pill">
        <span class="dot" class:green={ui.step === 'done' && ui.recorded} class:red={ui.step === 'error'} aria-hidden="true"></span>
        {ui.step === 'starting' ? 'Filling…' : ui.step === 'done' ? (ui.recorded ? 'Applied' : 'Employer confirmed') : 'Didn’t open'}
      </span>
    {/if}
  </header>

  {#if ui.step === 'starting'}
    <div class="enter workspace" role="status">
      <div class="browser" aria-hidden="true" bind:this={browserBox}>
        <div class="chrome"><span class="one">{company} application form</span><span style="font-weight: 700; white-space: nowrap">Live view · you submit here</span></div>
        <div style="padding: 24px 32px 28px; display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 18px">
          <span class="skel-light" style="grid-column: span 2; width: 55%; height: 20px"></span>
          {#each Array(6) as _, i (i)}<span class="skel-light" style="height: 38px"></span>{/each}
          <span class="skel-light" style="grid-column: span 2; height: 72px"></span>
        </div>
      </div>
      <aside class="helper">
        <div class="hcard">
          <h2 class="hhead">Setting up the form</h2>
          <ol class="steps">
            {#each STEPS as s, i (s)}
              <li class:done={i < progress} class:now={i === progress}>
                <span class="sicon" aria-hidden="true">
                  {#if i < progress}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"></path></svg>
                  {:else if i === progress}<span class="spin"></span>{/if}
                </span>
                {s}
              </li>
            {/each}
          </ol>
        </div>
        <p class="hnote">This can take up to a minute. Leaving this page ends the session.</p>
      </aside>
    </div>
  {:else if ui.step === 'open'}
    {@const review = !phone || ui.view === 'review'}
    {@const answering = !phone || ui.view === 'answer'}
    <div class="enter workspace" class:phone-review={phone && review}>
      {#if review}
        <div class="liveside">
          {#if phone}
            <div class="reviewbar">
              <button class="btn sm" type="button" onclick={() => show('answer')}>
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 6l-6 6 6 6"></path></svg>
                Back to answers
              </button>
              <span class="hnote">Check the form, then tap its Submit. Change answers in Back to answers.</span>
            </div>
          {/if}
          {#if ui.captcha}
            <div role="status" class="banner">{role.company_name} is asking for a captcha. Solve it in the form below.</div>
          {/if}
          <div class="browser">
            <div class="chrome"><span class="one">{host}</span><span style="font-weight: 700; white-space: nowrap">Live view · you submit here</span></div>
            {#if ui.liveViewUrl}
              <iframe
                src={ui.liveViewUrl}
                title="{company} application form, for you to review and submit"
                sandbox="allow-same-origin allow-scripts"
                allow="clipboard-read; clipboard-write"
              ></iframe>
            {:else}
              <div class="demo-live"><p class="hnote" style="color: #3a3f48">In a real session, {company} form appears here, filled in with your answers.</p></div>
            {/if}
          </div>
        </div>
      {/if}
      {#if answering}
        <aside class="helper" aria-label="Your answers" tabindex="-1">
          {#if phone && ui.captcha}
            <div role="status" class="banner">{role.company_name} is asking for a captcha. Solve it in Review and submit.</div>
          {/if}
          <AnswerPanel
            bind:fields={ui.fields}
            leftForUser={ui.leftForUser}
            similar={ui.similar}
            saved={ui.saved}
            review={ui.review}
            profileKeys={ui.profileKeys}
            canSuggest={ui.canSuggest}
            drafted={ui.drafts.map((d) => d.label)}
            {answer}
            {search}
            {suggest}
            onbusy={(n) => (writing = n)}
          >
            {#snippet drafts()}
              {#if ui.step === 'open'}
                {#each ui.drafts as d, i (d.label)}
                  <div class="hcard">
                    <h2 class="hhead">Redraft with a note</h2>
                    <div style="display: flex; flex-direction: column; gap: 4px">
                      <span style="font-size: 14px; font-weight: 800; line-height: 1.4">{d.label}</span>
                      <span style="font-size: 12px; font-weight: 700; color: #9aa3b2">{d.busy ? 'Redrafting…' : d.redrafted ? 'Redrafted with your note' : 'Drafted from your CV'}</span>
                    </div>
                    <label for="draftNote{i}" style="font-size: 13px; font-weight: 700; color: #c9cfda">Add a fact or steer it (optional)</label>
                    <textarea id="draftNote{i}" class="input" rows="3" maxlength="500" bind:value={d.note} placeholder="e.g. Mention the dashboards I built in my internship" style="min-height: 76px; font-size: 14px"></textarea>
                    <button class="btn sm" type="button" onclick={() => redraft(d)} aria-busy={d.busy}>
                      {#if d.busy}<span class="spin" aria-hidden="true"></span>{/if}
                      <span>{d.busy ? 'Redrafting…' : d.redrafted ? 'Redraft again' : 'Redraft'}</span>
                    </button>
                    {#if d.error}<p class="formmsg" role="alert">{d.error}</p>{/if}
                    <span style="font-size: 12px; line-height: 1.5; color: #9aa3b2">Only your CV and your note are used. The new text goes into the form.</span>
                  </div>
                {/each}
              {/if}
            {/snippet}
          </AnswerPanel>
          <p class="hnote">
            {ui.filled.length ? `${ui.filled.slice(0, 6).join(', ')}${ui.filled.length > 6 ? ' and more' : ''} are in. ` : ''}You press Submit in the form. When
            {role.company_name} shows its confirmation page, JobScanr tries to move this role to Applied.
          </p>
          {#if phone}
            <div class="nextbar">
              <button class="btn btn-white" type="button" onclick={() => show('review')}>Review and submit</button>
            </div>
          {/if}
        </aside>
      {/if}
    </div>
  {:else if ui.step === 'done'}
    <div class="enter outcome" role="status">
      <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#3ddc97" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M8 12.5l2.8 2.8L16.5 9.5"></path></svg>
      <h2 style="margin: 0; font-size: 26px; font-weight: 800">{role.company_name} confirmed your application.</h2>
      <p class="lead">{ui.recorded ? 'JobScanr verified this in Applied when it checked.' : 'JobScanr couldn’t verify this in Applied. Go back to the role to check its status.'}</p>
      <div style="display: flex; gap: 10px; flex-wrap: wrap">
        {#if !ui.recorded}<button class="btn" type="button" onclick={back}>Back to the role</button>{/if}
        <a class="btn btn-white" href="/inbox">Next role</a>
      </div>
    </div>
  {:else}
    <div class="enter outcome" role="alert">
      <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#ff7a7a" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M12 7.5v5.5M12 16.5v.01"></path></svg>
      <h2 style="margin: 0; font-size: 26px; font-weight: 800">{ui.title ?? `${company} form didn’t open.`}</h2>
      <p class="lead">{ui.text}</p>
      <div style="display: flex; gap: 10px; flex-wrap: wrap">
        <a class="btn btn-white" href={role.url} target="_blank" rel="noopener noreferrer">Apply on {company} site</a>
        <button class="btn" type="button" onclick={start}>Try again</button>
      </div>
    </div>
  {/if}
</section>
