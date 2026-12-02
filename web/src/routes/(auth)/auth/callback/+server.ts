import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { flagCookie } from '$lib/cookies';
import { sameSitePath } from '$lib/safeUrl';

const FAILED = '/login?error=Google sign-in failed. Please try again.';
const NOT_INVITED = '/login?error=This Google account has no JobScanr access yet. Ask the owner to invite you.';

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
  const code = url.searchParams.get('code');
  // Only same-site paths: an absolute or protocol-relative `next` would be an open redirect.
  const next = sameSitePath(url.searchParams.get('next'), url.origin);
  if (!code || !locals.supabase) redirect(303, FAILED);

  let target = FAILED;
  try {
    const { data, error } = await locals.supabase.auth.exchangeCodeForSession(code);
    if (!error && data.user) {
      // Any Google account can finish OAuth; only those with a users row (added by the owner) are let in.
      const { data: row, error: rowError } = await locals.supabase.from('users').select('id').eq('auth_user_id', data.user.id).maybeSingle();
      if (row) target = next;
      else {
        if (!rowError) target = NOT_INVITED;
        await locals.supabase.auth.signOut().catch(() => {});
      }
    }
  } catch (e: any) {
    console.error('Failed to exchange code for session:', e?.message || e);
  }
  if (target === next) cookies.delete('jobscanr_logged_out', flagCookie(url));
  redirect(303, target);
};
