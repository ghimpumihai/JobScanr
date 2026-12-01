import { redirect } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { flagCookie } from '$lib/cookies';
import { sameSitePath } from '$lib/safeUrl';

export const GET: RequestHandler = async ({ url, locals, cookies }) => {
  const code = url.searchParams.get('code');
  // Only same-site paths: an absolute or protocol-relative `next` would be an open redirect.
  const next = sameSitePath(url.searchParams.get('next'), url.origin);

  if (code && locals.supabase) {
    try {
      const { error } = await locals.supabase.auth.exchangeCodeForSession(code);
      if (!error) {
        cookies.delete('jobscanr_logged_out', flagCookie(url));
        throw redirect(303, next);
      }
    } catch (e: any) {
      if (e?.status === 303) throw e;
      console.error('Failed to exchange code for session:', e?.message || e);
    }
  }

  throw redirect(303, '/login?error=Google sign-in failed. Please try again.');
};
