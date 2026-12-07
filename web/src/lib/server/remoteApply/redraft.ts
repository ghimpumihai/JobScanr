// Redraft with a note (#142): during a live Fill it for me session, the user adds a fact or a steer to one drafted
// answer; Groq writes a new draft with the same prompt as the pipeline's drafts (jobs/apply/draft_prompt.json), and
// it is typed into that one field. The note is fenced as data and never stored; equal-opportunity answers and the
// profile are never sent. The user still reviews the answer and clicks Submit (constitution 1.5).
import type { SupabaseClient } from '@supabase/supabase-js';
import { extractText, getDocumentProxy } from 'unpdf';
import { MAX_CV_SIZE } from '$lib/cvFile';
import { fetchDescription } from '../description';
import PROMPT from '../../../../../jobs/apply/draft_prompt.json';
import { needsAnswer, planHints, typeAnswer, type FillPlan, type FormField } from './fill';
import { DEFAULT_MODEL, draftingModels, GroqCooldowns } from './groqRouting';
import { SESSION_SECONDS } from './provider';
import { deps, firstPage, isEnabled, onFormHost, openSession, RemoteError } from './session';

export const PER_QUESTION = 3;
export const PER_SESSION = 10; // with DAILY_CAP sessions, at most 50 redrafts per user per day
export const MAX_NOTE = 500;
// The same limits as jobs/apply/llm_answers.py.
const MAX_CV_CHARS = 8000;
const MIN_CV_CHARS = 200;
const MAX_JD_CHARS = 4000;
const MAX_WORDS = 150;
const MAX_CHARS = 1000;
const GROQ_URL = 'https://api.groq.com/openai/v1/chat/completions';

/** Swapped in tests; nothing else changes them. */
export const redraftDeps = {
  fetch: (url: string, init?: RequestInit): Promise<Response> => fetch(url, init),
  cvText,
  typeAnswer,
  groqCooldowns: new GroqCooldowns()
};

// shortcut: counts live in this server's memory, so a restart resets them and each server instance has its own;
// move them to a column of remote_apply_sessions the user cannot write if the trial grows beyond a few users.
const counts = new Map<number, { total: number; byQuestion: Map<string, number>; until: number }>();

/** Plain text of a PDF CV, as llm_answers.extract_cv_text gives it, or null. */
export async function cvText(cv: { name: string; buffer: Buffer }): Promise<string | null> {
  if (!cv.name.toLowerCase().endsWith('.pdf')) return null; // shortcut: DOCX CVs are not read here yet
  try {
    const pdf = await getDocumentProxy(new Uint8Array(cv.buffer));
    const { text } = await extractText(pdf, { mergePages: false });
    const lines = (text as string[]).slice(0, 5).join('\n').split('\n').map((l) => l.split(/\s+/).filter(Boolean).join(' '));
    const joined = lines.filter(Boolean).join('\n');
    return joined.length >= MIN_CV_CHARS ? joined.slice(0, MAX_CV_CHARS) : null;
  } catch {
    return null;
  }
}

/** Fills {name} placeholders in one pass, so text put in is never read as a placeholder. */
const fillIn = (lines: string[], values: Record<string, string>) =>
  lines.join('\n').replace(/\{(\w+)\}/g, (m, key: string) => values[key] ?? m);

/**
 * The chat messages for a redraft. Angle brackets are dropped from the note, the employer's question and the job
 * description, so none of them can close its own tag (jobs/apply/llm_answers.py does the same for the pipeline).
 */
export function redraftMessages(question: string, jobDescription: string, cv: string, note: string) {
  const plain = (text: string) => text.replace(/[<>]/g, '');
  const fenced = plain(note).trim();
  return [
    { role: 'system', content: fillIn(PROMPT.system, { max_words: String(MAX_WORDS) }) },
    {
      role: 'user',
      content: fillIn(PROMPT.user, {
        cv: cv.slice(0, MAX_CV_CHARS),
        job_description: plain(jobDescription.slice(0, MAX_JD_CHARS)),
        question: plain(question),
        note: fenced ? fillIn(PROMPT.note, { note: fenced }) : ''
      })
    }
  ];
}

/** truncate_answer in jobs/apply/llm_answers.py: cut at the last sentence end inside the limits, else a whole word. */
function truncate(raw: string): string {
  const text = raw.split(/\s+/).filter(Boolean).join(' ');
  const limit = Math.min(text.split(' ').slice(0, MAX_WORDS).join(' ').length, MAX_CHARS);
  if (text.length <= limit) return text;
  const ends = [...text.matchAll(/[.!?](?=\s|$)/g)].map((m) => m.index + 1).filter((end) => end <= limit);
  if (ends.length) return text.slice(0, ends.at(-1));
  const space = text.lastIndexOf(' ', limit);
  return space > 0 ? text.slice(0, space) : text.slice(0, limit);
}

/** The posting's description as plain text, from the same live fetch as the role panel; '' when it cannot be read. */
async function jobDescription(platform: string, ident: string, externalId: string): Promise<string> {
  try {
    const d = await fetchDescription(platform, ident, externalId, redraftDeps.fetch as typeof fetch);
    return (d?.blocks ?? []).map((b) => ('h' in b ? b.h : 'p' in b ? b.p : b.li.join('\n'))).join('\n');
  } catch {
    return '';
  }
}

/**
 * Same-account Groq chat, with a bounded fallback when one model is rate-limited. `onAttempt` runs synchronously just
 * before each request is handed to the transport (#193): never for a model skipped in cooldown or a missing key.
 */
export async function groq(
  messages: { role: string; content: string }[],
  { maxTokens = 1000, timeoutMs = 20_000, onAttempt }: { maxTokens?: number; timeoutMs?: number; onAttempt?: () => void } = {}
): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new RemoteError(503, 'Redraft is not set up on this server.');
  const signal = AbortSignal.timeout(timeoutMs);
  const busy = () => new RemoteError(429, 'The drafting service is busy. Try again later.');
  for (const model of draftingModels(process.env.GROQ_MODEL || DEFAULT_MODEL)) {
    if (!redraftDeps.groqCooldowns.available(model)) continue;
    let res: Response;
    try {
      const init: RequestInit = {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        // gpt-oss needs low effort to leave room to answer.
        body: JSON.stringify({ model, temperature: 0.3, max_tokens: maxTokens, ...(model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {}), messages }),
        signal
      };
      onAttempt?.();
      res = await redraftDeps.fetch(GROQ_URL, init);
    } catch {
      throw new RemoteError(502, 'Could not reach the drafting service. Try again.');
    }
    if (res.status === 429) {
      if (await redraftDeps.groqCooldowns.throttle(res, model)) continue;
      throw busy();
    }
    const content = res.ok ? (await res.json().catch(() => null))?.choices?.[0]?.message?.content : null;
    if (typeof content !== 'string') throw new RemoteError(502, 'The drafting service did not answer. Try again.');
    return content;
  }
  throw busy();
}

export async function redraft(
  sb: SupabaseClient,
  authUserId: string,
  sessionId: number,
  label: string,
  note: string
): Promise<{ draft: string; leftForUser: string[]; fields: FormField[] }> {
  if (!isEnabled()) throw new RemoteError(503, 'Fill it for me is switched off.');
  if (!label || label.length > 500) throw new RemoteError(400, 'Unknown question.');
  if (note.length > MAX_NOTE) throw new RemoteError(400, `Keep the note to ${MAX_NOTE} characters.`);

  const { data: user } = await sb
    .from('users')
    .select('id, resume_storage_path, resume_filename, llm_drafts_enabled')
    .eq('auth_user_id', authUserId)
    .single();
  if (!user) throw new RemoteError(500, 'Could not load your profile.');
  if (!user.llm_drafts_enabled) throw new RemoteError(403, 'Turn on drafted answers in Settings first.');

  const { row, posting } = await openSession(sb, user.id, sessionId);

  const { data: planRow } = await sb.from('application_fill_plans').select('plan').eq('application_id', row.application_id).maybeSingle();
  // Only the open-ended questions the pipeline drafts: never a fact, equal-opportunity or saved-answer field.
  const entry = (planRow?.plan as FillPlan | undefined)?.for_user?.find((q) => q.label === label && q.reason === 'open_ended');
  if (!entry) throw new RemoteError(404, 'Only drafted questions can be redrafted.');

  const now = deps.now().getTime();
  for (const [id, c] of counts) if (c.until < now) counts.delete(id);
  const count = counts.get(row.id) ?? { total: 0, byQuestion: new Map<string, number>(), until: now + SESSION_SECONDS * 1000 };
  if (count.total >= PER_SESSION) throw new RemoteError(429, `You can redraft ${PER_SESSION} times per form.`);
  if ((count.byQuestion.get(label) ?? 0) >= PER_QUESTION) throw new RemoteError(429, `You can redraft each answer ${PER_QUESTION} times.`);

  if (!user.resume_storage_path) throw new RemoteError(422, 'Upload a CV in Settings first.');

  // Reserve the slot now, before any await: overlapping requests all passed the checks above, so counting after the
  // Groq call let a burst spend far more than the caps. A request that fails before reaching Groq gives it back.
  count.total += 1;
  count.byQuestion.set(label, (count.byQuestion.get(label) ?? 0) + 1);
  counts.set(row.id, count);
  let spent = false;
  let content: string;
  let connection: Awaited<ReturnType<ReturnType<typeof deps.provider>['connection']>>;
  try {
    // The session must still be live before Groq is paid for.
    connection = await deps
      .provider(row.provider)
      .connection(row.provider_session_id)
      .catch(() => null);
    if (!connection) throw new RemoteError(409, 'This fill session has ended.');
    const { data: blob } = await sb.storage.from('resumes').download(user.resume_storage_path);
    if (!blob) throw new RemoteError(502, 'Could not read your CV.');
    if (blob.size > MAX_CV_SIZE) throw new RemoteError(422, 'Your CV is larger than 2 MB.'); // as startSession: parse nothing bigger
    const cv = await redraftDeps.cvText({ name: user.resume_filename ?? user.resume_storage_path, buffer: Buffer.from(await blob.arrayBuffer()) });
    if (!cv) throw new RemoteError(422, 'JobScanr cannot read the text of your CV, so it cannot redraft this answer.');

    const jd = await jobDescription(posting?.companies?.ats_platform ?? '', posting?.companies?.ats_identifier ?? '', String(posting?.external_id ?? ''));
    // Kept once a request is actually sent, whatever its outcome; fallback to a second model is still one redraft.
    content = await groq(redraftMessages(label, jd, cv, note), { onAttempt: () => (spent = true) });
  } catch (e) {
    if (!spent) {
      count.total -= 1;
      count.byQuestion.set(label, (count.byQuestion.get(label) ?? 1) - 1);
    }
    throw e;
  }
  if (content.replace(/^["'`*.!\s]+|["'`*.!\s]+$/g, '').toUpperCase() === 'SKIP') {
    throw new RemoteError(422, 'Only you can answer this one. Type it in the form.');
  }
  const draft = truncate(content);
  if (!draft) throw new RemoteError(502, 'The drafting service did not answer. Try again.');

  const browser = await deps.connect(connection);
  try {
    const page = await firstPage(browser);
    // The user drives the live view and may have left the form; a draft is typed only on the ATS form host.
    if (!onFormHost(page.url(), posting?.companies?.ats_platform ?? '')) throw new RemoteError(409, 'The form is no longer open in the live view, so nothing was typed.');
    const fields = await redraftDeps.typeAnswer(page, entry.name, draft, planHints(planRow?.plan ?? null));
    if (!fields) throw new RemoteError(409, 'That question is no longer on the form.');
    return { draft, leftForUser: fields.filter(needsAnswer).map((f) => f.label), fields };
  } finally {
    await browser.close().catch(() => {}); // disconnects; the live view keeps the session
  }
}
