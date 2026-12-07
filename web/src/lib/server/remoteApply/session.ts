// Remote fill sessions for the apply spike (#129). JobScanr opens the employer's form in a remote browser,
// fills it, and hands the user a live view; the user always clicks Submit. Applied is recorded only from the
// employer's confirmation page, through the same user-scoped update as Mark as Applied.
// Every database call runs with the user's own Supabase session, so RLS and the status trigger apply.
import type { SupabaseClient } from '@supabase/supabase-js';
import { chromium, type Browser, type Page } from 'playwright-core';
import { MAX_CV_SIZE } from '$lib/cvFile';
import { safeHttpUrl } from '$lib/safeUrl';
import { captchaVisible, isConfirmation } from './detect';
import { rememberable } from '$lib/remember';
import { applyMemory, fillPage, LeftFormError, normalizeQuestion, openEnded, planHints, searchField, writeField, type FillPlan, type FillProfile, type FormField } from './fill';
import { getProvider, isSignedSession, SESSION_SECONDS, signSession, type Connection, type RemoteProvider, type ViewSize } from './provider';

export const DAILY_CAP = 5;
const LEFT_ATS = 'The form moved to another site, so nothing more was filled. Use the Apply link instead.';
// Only the ATS-hosted form pages, so the remote browser is never sent anywhere else.
const FORM_HOSTS: Record<string, string> = {
  greenhouse: 'job-boards.greenhouse.io',
  lever: 'jobs.lever.co',
  ashby: 'jobs.ashbyhq.com'
};

/** True when `url` is https on this platform's form host: where the remote browser may type details and upload a CV. */
export function onFormHost(url: string, platform: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname === FORM_HOSTS[platform];
  } catch {
    return false;
  }
}

/** Swapped in tests; nothing else changes them. */
export const deps = {
  /** No name: the one REMOTE_APPLY_PROVIDER picks, for new sessions. With a name: the one that made a session. */
  provider: (name?: string): RemoteProvider => getProvider(name),
  connect: (c: Connection): Promise<Browser> => chromium.connectOverCDP(c.url, { headers: c.headers }),
  fill: fillPage,
  write: writeField,
  search: searchField,
  captchaVisible,
  now: () => new Date()
};

export class RemoteError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

export interface StartResult {
  sessionId: number;
  liveViewUrl: string;
  /** Labels the user must answer: open-ended and unanswered questions, plus fields that could not be filled. */
  leftForUser: string[];
  /** Labels of the fields filled for the user; labels only, so never an equal-opportunity answer. */
  filled: string[];
  /** Drafted answers typed into the form, for review and Redraft. */
  drafts: { label: string; text: string }[];
  /** Every field as read back after the fill, for the answer panel; empty if the form could not be read. */
  fields: FormField[];
  /** Labels filled from a saved answer to a similar question: the user should check them. */
  similar: string[];
  /** Labels filled from a saved answer to the same question. */
  saved: string[];
  /** Saved answers left for the user to check, not typed: essays, salary and right-to-work questions (reviewOnly). */
  review: { key: string; value: string }[];
  /** Keys of the fields filled from the profile: the panel offers no "Remember this answer" on them. */
  profileKeys: string[];
  /** Whether "Suggest answers from my CV" can work for this user now (drafts on, a PDF CV, Groq set up). */
  canSuggest: boolean;
}

// The window is the user's view area, within bounds a form lays out in (a small phone's live view up to a wide laptop).
const SIZE = { width: [320, 1600], height: [400, 1200] } as const;

/** The view size the page sent, clamped; undefined when either is not a whole number (the provider's default then). */
export function viewSize(width: unknown, height: unknown): ViewSize | undefined {
  const n = (v: unknown) => (typeof v === 'string' && /^\d{1,5}$/.test(v) ? Number(v) : typeof v === 'number' && Number.isInteger(v) ? v : NaN);
  const [w, h] = [n(width), n(height)];
  if (!Number.isFinite(w) || !Number.isFinite(h)) return undefined;
  const clamp = (v: number, [lo, hi]: readonly [number, number]) => Math.min(hi, Math.max(lo, v));
  return { width: clamp(w, SIZE.width), height: clamp(h, SIZE.height) };
}

export type SessionState = 'open' | 'submitted' | 'abandoned' | 'expired' | 'error' | 'posting_gone';
/** `submitted` and `unrecorded` both mean employer confirmation; only `submitted` verifies Applied in the tracker. */
export type CheckState = SessionState | 'unrecorded';

export const isPdf = (name: string | null | undefined) => (name ?? '').toLowerCase().endsWith('.pdf');

/** True when "Suggest answers from my CV" can work for this user: drafts on, a PDF CV, and Groq set up on the server. */
export const canSuggest = (user: { llm_drafts_enabled?: boolean; resume_storage_path?: string | null; resume_filename?: string | null }) =>
  Boolean(user.llm_drafts_enabled && user.resume_storage_path && isPdf(user.resume_filename ?? user.resume_storage_path) && process.env.GROQ_API_KEY);

export function isEnabled(): boolean {
  return process.env.REMOTE_APPLY_ENABLED === 'true';
}

/** The bare application form on the ATS's own host, or null. */
export function formUrl(platform: string, posting: { url?: string | null; external_id?: string; ats_identifier?: string }, plan: FillPlan | null): string | null {
  let url: string | null = null;
  if (platform === 'greenhouse') {
    url =
      plan?.posting_url ??
      (posting.ats_identifier && posting.external_id
        ? `https://job-boards.greenhouse.io/embed/job_app?${new URLSearchParams({ for: posting.ats_identifier, token: posting.external_id })}`
        : null);
  } else if (platform === 'lever' || platform === 'ashby') {
    const suffix = platform === 'lever' ? '/apply' : '/application';
    const base = (posting.url ?? '').split(/[?#]/)[0].replace(/\/+$/, '');
    url = base ? (base.endsWith(suffix) ? base : base + suffix) : null;
  }
  if (!url || safeHttpUrl(url) === '#') return null;
  const parsed = new URL(url);
  return parsed.protocol === 'https:' && parsed.hostname === FORM_HOSTS[platform] ? url : null;
}

// Error messages from a CDP connection can contain the connect URL and its key; log only the error's name.
const errorName = (e: unknown) => (e instanceof Error ? e.name : 'Error');

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export async function firstPage(browser: Browser): Promise<Page> {
  const context = browser.contexts()[0];
  if (!context) throw new Error('no browser context');
  return context.pages().at(-1) ?? (await context.newPage());
}

export async function startSession(sb: SupabaseClient, authUserId: string, applicationId: number, size?: ViewSize): Promise<StartResult> {
  if (!isEnabled()) throw new RemoteError(503, 'Fill it for me is switched off.');

  const { data: user, error: userError } = await sb
    .from('users')
    .select('id, email, resume_storage_path, resume_filename, screening_defaults, resume_data, llm_drafts_enabled')
    .eq('auth_user_id', authUserId)
    .single();
  if (userError || !user) throw new RemoteError(500, 'Could not load your profile.');

  const { data: app } = await sb
    .from('applications')
    .select('id, status, job_postings!inner(url, external_id, companies!inner(ats_platform, ats_identifier))')
    .eq('id', applicationId)
    .single();
  if (!app) throw new RemoteError(404, 'Application not found.');
  if (app.status !== 'manual_apply') throw new RemoteError(409, 'Only applications in To Apply can be filled.');
  const posting: any = app.job_postings; // nested join rows are untyped
  const platform: string = posting?.companies?.ats_platform ?? '';
  if (!FORM_HOSTS[platform]) throw new RemoteError(422, 'Fill it for me works on Greenhouse, Lever and Ashby only.');

  const midnight = deps.now();
  midnight.setUTCHours(0, 0, 0, 0);
  const { count, error: countError } = await sb
    .from('remote_apply_sessions')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', user.id)
    .gte('started_at', midnight.toISOString());
  if (countError) throw new RemoteError(500, 'Could not check your daily limit.');
  // Parallel starts all read this count; the insert trigger remote_apply_daily_cap (db/schema.sql) is the real limit.
  if ((count ?? 0) >= DAILY_CAP) throw new RemoteError(429, `You have used all ${DAILY_CAP} fills for today.`);

  if (!user.resume_storage_path) throw new RemoteError(422, 'Upload a CV in Settings first.');
  const { data: blob, error: cvError } = await sb.storage.from('resumes').download(user.resume_storage_path);
  if (cvError || !blob) throw new RemoteError(502, 'Could not read your CV.');
  const buffer = Buffer.from(await blob.arrayBuffer()); // memory only (constitution 1.2)
  if (buffer.length > MAX_CV_SIZE) throw new RemoteError(422, 'Your CV is larger than 2 MB.');
  // The name the user uploaded, not the storage object's: employers see it.
  const cv = { name: text(user.resume_filename) ?? 'cv.pdf', mimeType: blob.type || 'application/pdf', buffer };

  const { data: planRow } = await sb.from('application_fill_plans').select('plan').eq('application_id', app.id).maybeSingle();
  const plan: FillPlan | null = planRow?.plan ?? null;
  // Opting out takes effect now, not at the next plan refresh (#59).
  if (!user.llm_drafts_enabled) for (const q of plan?.for_user ?? []) delete q.draft;
  // Answer memory as it is now: by the pipeline's link (drafting on only) or by the same question text, also for old
  // plans and for questions no plan lists (Lever and Ashby have none).
  const { data: memory } = await sb.from('user_answers').select('id, question_key, answer').eq('user_id', user.id);
  const savedAnswers = applyMemory(plan, memory ?? [], Boolean(user.llm_drafts_enabled));
  const url = formUrl(platform, { url: posting.url, external_id: posting.external_id, ats_identifier: posting.companies?.ats_identifier }, plan);
  if (!url) throw new RemoteError(422, 'This posting has no form page JobScanr can open.');

  const urls = user.resume_data?.urls ?? {};
  const education = user.screening_defaults?.education ?? {};
  const profile: FillProfile = {
    full_name: text(user.screening_defaults?.full_name),
    email: text(user.email),
    phone: text(user.resume_data?.phone),
    location: text(user.resume_data?.location),
    linkedin: text(urls.linkedin),
    github: text(urls.github),
    portfolio: text(urls.portfolio),
    education: {
      school: text(education.school),
      degree: text(education.degree),
      field_of_study: text(education.field_of_study),
      graduation_year: education.graduation_year ? String(education.graduation_year) : undefined
    },
    eeo: user.screening_defaults?.eeo ?? {}
  };

  const provider = deps.provider();
  // A session nobody polled (the drawer closed while it was starting) would block this application for good:
  // expire its row and release its browser, in case the provider has not timed it out yet.
  const { data: stale } = await sb
    .from('remote_apply_sessions')
    .update({ status: 'expired', ended_at: deps.now().toISOString() })
    .eq('application_id', app.id)
    .eq('status', 'open')
    .lt('started_at', new Date(deps.now().getTime() - SESSION_SECONDS * 1000).toISOString())
    .select('id, provider, provider_session_id, provider_session_sig');
  for (const s of stale ?? []) {
    // try, not .catch: getProvider throws at once when that provider is no longer configured.
    try {
      // Only an id this server signed: the column is user-writable.
      if (isSignedSession(s)) await deps.provider(s.provider).release(s.provider_session_id);
    } catch {
      // best effort: the provider's own timeout ends it anyway
    }
  }
  const { data: row, error: insertError } = await sb
    .from('remote_apply_sessions')
    .insert({ application_id: app.id, user_id: user.id, provider: provider.name })
    .select('id')
    .single();
  if (insertError || !row) {
    if (insertError?.code === '23505') throw new RemoteError(409, 'A fill session is already open for this application.');
    if (insertError?.code === 'P0001') throw new RemoteError(429, `You have used all ${DAILY_CAP} fills for today.`);
    throw new RemoteError(500, 'Could not start a fill session.');
  }
  const finish = (status: SessionState, extra: Record<string, unknown> = {}) =>
    sb.from('remote_apply_sessions').update({ status, ended_at: deps.now().toISOString(), ...extra }).eq('id', row.id);

  let providerId: string | undefined;
  let browser: Browser | undefined;
  try {
    const created = await provider.create(size);
    providerId = created.id;
    const { error: saveError } = await sb
      .from('remote_apply_sessions')
      .update({ provider_session_id: providerId, provider_session_sig: signSession(row.id, provider.name, providerId) })
      .eq('id', row.id);
    // Without the ID no later check could find or release this session, so stop here.
    if (saveError) throw new Error('could not save the provider session id');
    browser = await deps.connect(created.connection);
    const page = await firstPage(browser);
    // Only the window size, never a device or user agent (constitution 1.5); Cloudflare takes it here, not at create.
    if (size) await page.setViewportSize(size).catch(() => {});
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (response && (response.status() === 404 || response.status() === 410)) {
      await provider.release(providerId).catch(() => {});
      await finish('posting_gone');
      throw new RemoteError(410, 'This posting is no longer open.');
    }
    await page.locator('input, textarea, select').first().waitFor({ state: 'attached', timeout: 20_000 }).catch(() => {});
    // A redirect (server or script) off the ATS must not get the CV and details: the allowlist above only covers the
    // address we opened, not where the page ended up.
    if (!onFormHost(page.url(), platform)) {
      await provider.release(providerId).catch(() => {});
      await finish('error', { error: 'left_ats' });
      throw new RemoteError(502, LEFT_ATS);
    }
    const result = await deps.fill(page, plan, profile, cv, savedAnswers);
    const captcha = await deps.captchaVisible(page);
    await sb
      .from('remote_apply_sessions')
      .update({ fields_planned: result.planned, fields_filled: result.filled, fields_unfilled: result.unfilled.length, captcha_seen: captcha })
      .eq('id', row.id);
    // Disconnect first: Cloudflare hands out the live view over a connection of its own.
    await browser.close().catch(() => {});
    browser = undefined;
    // One retry before giving up a form that is already filled; a 429 still ends in the quota message below.
    const id = providerId;
    const liveViewUrl = await provider.liveViewUrl(id).catch(() => provider.liveViewUrl(id));
    const remembered = new Map(result.remembered.map((r) => [r.label, r.similar]));
    const forUser = (plan?.for_user ?? []).flatMap((q) => {
      if (result.drafted.includes(q.label)) return [{ label: q.label, text: `${q.label} (draft typed in, please review)` }];
      const similar = remembered.get(q.label);
      if (similar === undefined) return [{ label: q.label, text: q.label }];
      return similar ? [{ label: q.label, text: `${q.label} (saved answer to a similar question, please check)` }] : []; // exact: answered
    });
    const listed = [...forUser, ...result.unfilled.map((label) => ({ label, text: label }))];
    // Required fields the plan never saw (#137); a question listed once is not listed again.
    const keys = new Set<string>();
    const unique = [...listed, ...result.required.map((label) => ({ label, text: label }))].filter(({ label }) => {
      const key = normalizeQuestion(label);
      return !keys.has(key) && keys.add(key);
    });
    // The answer panel shows every field it found; this list keeps the rest (file questions, questions not on the form).
    const shown = new Set(result.fields.map((f) => normalizeQuestion(f.label)));
    const leftForUser = unique.filter(({ label }) => !shown.has(normalizeQuestion(label))).map((e) => e.text);
    const drafts = (plan?.for_user ?? []).flatMap((q) => (q.draft && result.drafted.includes(q.label) ? [{ label: q.label, text: q.draft }] : []));
    const similar = result.remembered.filter((r) => r.similar).map((r) => r.label);
    const saved = result.remembered.filter((r) => !r.similar).map((r) => r.label);
    return {
      sessionId: row.id,
      liveViewUrl,
      leftForUser,
      filled: result.labels,
      drafts,
      fields: result.fields,
      similar,
      saved,
      review: result.review ?? [],
      profileKeys: result.profileKeys ?? [],
      canSuggest: canSuggest(user)
    };
  } catch (e) {
    if (e instanceof RemoteError) throw e;
    if (e instanceof LeftFormError) {
      // The page navigated off the form mid-fill (fillPage stopped before its next write).
      if (providerId) await provider.release(providerId).catch(() => {});
      await finish('error', { error: 'left_ats' });
      throw new RemoteError(502, LEFT_ATS);
    }
    const quota = (e as { status?: number })?.status === 429; // a free plan's daily or monthly minutes are used up
    console.error('Remote fill failed:', quota ? 'quota' : errorName(e));
    if (providerId) await provider.release(providerId).catch(() => {});
    await finish('error', { error: quota ? 'quota' : errorName(e) });
    if (quota) throw new RemoteError(503, 'The remote browser service has no free time left today. Use the Apply link instead.');
    throw new RemoteError(502, 'The remote browser could not open this form. Use the Apply link instead.');
  } finally {
    await browser?.close().catch(() => {}); // disconnects; the provider keeps the session for the live view
  }
}

/** Keep the same compare-and-set as Mark as Applied; never overwrite a newer tracker status. */
async function recordApplied(sb: SupabaseClient, id: number): Promise<boolean> {
  const submitted = (row: { id: number; status: string } | null | undefined) => row?.id === id && row.status === 'submitted';
  try {
    const { data, error } = await sb.from('applications').update({ status: 'submitted' })
      .eq('id', id).eq('status', 'manual_apply').select('id, status');
    if (!error && data?.length === 1 && submitted(data[0])) return true;
  } catch {
    // The request may have been applied even though no response reached us.
  }
  try {
    const { data, error } = await sb.from('applications').select('id, status').eq('id', id).maybeSingle();
    return !error && submitted(data);
  } catch {
    return false;
  }
}

/**
 * Checks an open session: records Applied on the employer's confirmation page, closes it when the switch is off or
 * it is too old. With `final` (the user closed the view), an unconfirmed session is closed as abandoned.
 */
export async function checkSession(sb: SupabaseClient, sessionId: number, final = false): Promise<{ state: CheckState; captcha?: boolean }> {
  const { data: row } = await sb
    .from('remote_apply_sessions')
    .select('id, status, provider, provider_session_id, provider_session_sig, captcha_seen, started_at, application_id, applications!inner(status, job_postings!inner(companies!inner(ats_platform)))')
    .eq('id', sessionId)
    .single();
  if (!row) throw new RemoteError(404, 'Session not found.');
  if (row.status === 'submitted') {
    // The saved session is evidence of employer confirmation, not evidence of the current tracker status.
    return { state: (row.applications as { status?: string } | null)?.status === 'submitted' ? 'submitted' : 'unrecorded' };
  }
  if (row.status !== 'open') return { state: row.status };

  // provider_session_id is user-writable: never hand an id this server did not sign to the provider with its credentials.
  if (row.provider_session_id && !isSignedSession(row)) {
    await sb.from('remote_apply_sessions').update({ status: 'expired', ended_at: deps.now().toISOString() }).eq('id', row.id).eq('status', 'open');
    return { state: 'expired' };
  }

  // The provider that made this session, even if REMOTE_APPLY_PROVIDER has changed since. If it is no longer
  // configured, nothing can reach the session: close the row so it does not stay open, and let the provider time out.
  let provider: RemoteProvider;
  try {
    provider = deps.provider(row.provider);
  } catch {
    await sb.from('remote_apply_sessions').update({ status: 'expired', ended_at: deps.now().toISOString() }).eq('id', row.id).eq('status', 'open');
    return { state: 'expired' };
  }
  const close = async (state: SessionState, extra: Record<string, unknown> = {}) => {
    if (row.provider_session_id) await provider.release(row.provider_session_id).catch(() => {});
    // Only an open row changes, so two tabs closing at once record one outcome.
    await sb
      .from('remote_apply_sessions')
      .update({ status: state, ended_at: deps.now().toISOString(), ...extra })
      .eq('id', row.id)
      .eq('status', 'open');
    return { state };
  };

  // Switched off or over age: still look for a confirmation once, then end it (a last-second submit still counts).
  const ending = !isEnabled() || deps.now().getTime() - new Date(row.started_at).getTime() > SESSION_SECONDS * 1000;
  const giveUp = () => close(final ? 'abandoned' : 'expired');
  let connection: Connection | null = null;
  if (row.provider_session_id) {
    try {
      connection = await provider.connection(row.provider_session_id);
    } catch {
      // A failed lookup (a 429, a network blip) is not an ended session; the next poll tries again.
      return final || ending ? giveUp() : { state: 'open' };
    }
  }
  if (!connection) return close('expired');

  const platform: string = (row.applications as any)?.job_postings?.companies?.ats_platform ?? '';
  let browser: Browser | undefined;
  try {
    browser = await deps.connect(connection);
    const page = await firstPage(browser);
    // Every application form has a CV upload; once it is gone, the form was sent. Its text only counts then
    // (isConfirmation), so it is read only then: each read competes with the live view for the remote browser.
    const formPresent = (await page.locator('input[type=file]').count().catch(() => 1)) > 0;
    const body = formPresent ? '' : (await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '')).slice(0, 20_000);
    const captcha = row.captcha_seen || (await deps.captchaVisible(page));
    if (isConfirmation(platform, page.url(), body, formPresent)) {
      const recorded = await recordApplied(sb, row.application_id);
      await close('submitted', { captcha_seen: captcha });
      return { state: recorded ? 'submitted' : 'unrecorded' };
    }
    if (final || ending) return close(final ? 'abandoned' : 'expired', { captcha_seen: captcha });
    if (captcha && !row.captcha_seen) await sb.from('remote_apply_sessions').update({ captcha_seen: true }).eq('id', row.id);
    return { state: 'open', captcha };
  } catch (e) {
    console.error('Remote session check failed:', errorName(e));
    return final || ending ? giveUp() : { state: 'open' }; // a failed check is retried on the next poll
  } finally {
    await browser?.close().catch(() => {});
  }
}

/**
 * The user's open fill session `sessionId`, with its posting: refused unless the row is theirs (`userId` is users.id),
 * open, younger than the session limit, and signed by this server (the provider id column is user-writable).
 */
export async function openSession(sb: SupabaseClient, userId: number, sessionId: number) {
  const { data: row } = await sb
    .from('remote_apply_sessions')
    .select('id, user_id, status, provider, provider_session_id, provider_session_sig, started_at, application_id, applications!inner(job_postings!inner(external_id, companies!inner(ats_platform, ats_identifier)))')
    .eq('id', sessionId)
    .single();
  if (!row || row.user_id !== userId) throw new RemoteError(404, 'Session not found.');
  const tooOld = deps.now().getTime() - new Date(row.started_at).getTime() > SESSION_SECONDS * 1000;
  if (row.status !== 'open' || tooOld || !isSignedSession(row)) throw new RemoteError(409, 'This fill session has ended.');
  const posting: any = (row.applications as any)?.job_postings; // nested join rows are untyped
  return { row, posting, platform: String(posting?.companies?.ats_platform ?? '') };
}

export const MAX_ANSWER = 5000;
const MAX_KEY = 600;
const MAX_VALUES = 300;
const NOT_TYPED = 'The form is no longer open in the live view, so nothing was typed.';

// shortcut: one write at a time per session in this server's memory; with several server instances two could still
// overlap, so move to a lock in the database if the trial grows beyond one instance (as redraft.ts's counters).
const writing = new Map<number, Promise<unknown>>();

/** What became of "Remember this answer": saved, or why not (the answer is in the form either way). */
export type MemoryResult = 'saved' | 'not_saved' | 'full' | 'too_long';
const MAX_MEMORY_ANSWER = 1000; // user_answers.answer's own limit

/**
 * Puts one answer from the answer panel into the remote form (`set`), or types a search and returns the options the
 * form shows (`search`). The value is never logged. With `remember`, an answer the form kept is saved to the user's
 * answer memory (fill-fact-answers FR-2), never an equal-opportunity, file, tick or essay one. Writes for one session
 * run one after the other.
 */
export async function answerField(
  sb: SupabaseClient,
  authUserId: string,
  sessionId: number,
  key: string,
  value: string | string[],
  mode: 'set' | 'search',
  /** A search field's query, typed again when its chosen option is set. */
  query?: string,
  remember = false
): Promise<{ field: FormField; memory?: MemoryResult } | { options: string[] }> {
  if (!isEnabled()) throw new RemoteError(503, 'Fill it for me is switched off.');
  if (!key || key.length > MAX_KEY) throw new RemoteError(400, 'Unknown question.');
  const values = Array.isArray(value) ? value : [value];
  if (values.length > MAX_VALUES || [...values, query ?? ''].some((v) => v.length > MAX_ANSWER)) throw new RemoteError(400, `Keep the answer to ${MAX_ANSWER} characters.`);

  const written = await onFormPage(sb, authUserId, sessionId, NOT_TYPED, async (page, { hints, plan, userId }) => {
    if (mode === 'search') {
      const options = await deps.search(page, key, values[0] ?? '', hints);
      if (!options) throw new RemoteError(409, 'That question changed. Answer it in the form.');
      return { options };
    }
    const field = await deps.write(page, key, value, hints, query);
    if (!field) throw new RemoteError(409, 'JobScanr could not put that answer in. Answer it in the form.');
    return { field, plan, userId };
  });
  if ('options' in written) return written;
  const { field, plan, userId } = written;
  // Only what the form kept, exactly: a value it changed or dropped is not the user's answer to remember.
  const kept = typeof value === 'string' && value.trim() !== '' && typeof field.value === 'string' && field.value.trim() === value.trim();
  if (!remember || !kept || !rememberable(field) || openEnded(plan, field.label)) return { field };
  return { field, memory: await saveAnswer(sb, userId, field.label, value.trim()) };
}

/** Saves one answer under its question's key for `userId` (users.id): updates the saved one, or adds it. Never throws. */
async function saveAnswer(sb: SupabaseClient, userId: number, label: string, answer: string): Promise<MemoryResult> {
  if (answer.length > MAX_MEMORY_ANSWER) return 'too_long';
  const question = label.slice(0, 500);
  const questionKey = normalizeQuestion(question);
  if (!questionKey) return 'not_saved';
  const update = async () => {
    const { error } = await sb
      .from('user_answers')
      .update({ answer, updated_at: deps.now().toISOString() })
      .eq('user_id', userId)
      .eq('question_key', questionKey);
    return error ? 'not_saved' : 'saved';
  };
  try {
    const { data: existing, error } = await sb.from('user_answers').select('id').eq('user_id', userId).eq('question_key', questionKey).maybeSingle();
    if (error) return 'not_saved';
    if (existing) return await update();
    const { error: insertError } = await sb.from('user_answers').insert({ user_id: userId, question, question_key: questionKey, answer });
    if (!insertError) return 'saved';
    if (insertError.code === 'P0001') return 'full'; // the database's 200-answer cap (db/schema.sql)
    if (insertError.code === '23505') return await update(); // saved meanwhile by a parallel answer
    console.error('Saving an answer failed:', insertError.code ?? 'unknown'); // the code only, never the answer
    return 'not_saved';
  } catch {
    return 'not_saved';
  }
}

/**
 * Runs `act` on the session's remote page, one at a time per session, only while the page is on the ATS form host.
 * `left`: the message when the user has left the form.
 */
export async function onFormPage<T>(
  sb: SupabaseClient,
  authUserId: string,
  sessionId: number,
  left: string,
  act: (page: Page, ctx: { hints: Record<string, string[]>; plan: FillPlan | null; userId: number }) => Promise<T>
): Promise<T> {
  const { data: user } = await sb.from('users').select('id').eq('auth_user_id', authUserId).single();
  if (!user) throw new RemoteError(500, 'Could not load your profile.');
  const { row, platform } = await openSession(sb, user.id, sessionId);
  const { data: planRow } = await sb.from('application_fill_plans').select('plan').eq('application_id', row.application_id).maybeSingle();
  const plan: FillPlan | null = planRow?.plan ?? null;
  const hints = planHints(plan);

  const run = (writing.get(row.id) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const connection = await deps
      .provider(row.provider)
      .connection(row.provider_session_id)
      .catch(() => null);
    if (!connection) throw new RemoteError(409, 'This fill session has ended.');
    const browser = await deps.connect(connection);
    try {
      const page = await firstPage(browser);
      // The user drives the live view and may have left the form; JobScanr acts only on the ATS form host.
      if (!onFormHost(page.url(), platform)) throw new RemoteError(409, left);
      return await act(page, { hints, plan, userId: user.id });
    } catch (e) {
      if (e instanceof RemoteError) throw e;
      if (e instanceof LeftFormError) throw new RemoteError(409, left);
      console.error('Remote answer failed:', errorName(e));
      throw new RemoteError(502, 'Could not reach the form. Try again, or answer it in the form.');
    } finally {
      await browser.close().catch(() => {}); // disconnects; the live view keeps the session
    }
  });
  writing.set(row.id, run);
  try {
    return await run;
  } finally {
    if (writing.get(row.id) === run) writing.delete(row.id);
  }
}
