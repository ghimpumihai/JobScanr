import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { flagCookie } from '$lib/cookies';
import { sameSitePath } from '$lib/safeUrl';

const FAILED = '/login?error=Google sign-in failed. Please try again.';

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
  const code = url.searchParams.get('code');
  // Only same-site paths: an absolute or protocol-relative `next` would be an open redirect.
  const next = sameSitePath(url.searchParams.get('next'), url.origin);
  if (!code || !locals.supabase) redirect(303, FAILED);

  let target = FAILED;
  try {
    const { data, error } = await locals.supabase.auth.exchangeCodeForSession(code);
    if (!error && data.user) {
      // Open sign-up: the first sign-in creates the account's users row (a no-op after that). If the call fails, the
      // check below still lets existing users in and refuses the rest with a plain failure.
      await locals.supabase.rpc('ensure_user_row');
      const { data: row } = await locals.supabase.from('users').select('id').eq('auth_user_id', data.user.id).maybeSingle();
      if (row) target = next;
      else {
        await locals.supabase.auth.signOut().catch(() => {});
      }
    }
  } catch (e: any) {
    console.error('Failed to exchange code for session:', e?.message || e);
  }
  if (target === next) cookies.delete('jobscanr_logged_out', flagCookie(url));
  redirect(303, target);
};
