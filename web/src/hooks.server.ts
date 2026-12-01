import { createSupabaseServerClient, isSupabaseConfigured } from '$lib/supabase/server';
import { flagCookie, sessionCookie } from '$lib/cookies';
import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';

export const handle: Handle = async ({ event, resolve }) => {
  event.locals.supabase = createSupabaseServerClient(event);
  const supabaseReady = isSupabaseConfigured();

  if (supabaseReady) {
    const {
      data: { user }
    } = await event.locals.supabase.auth.getUser();
    event.locals.user = user;
  } else {
    event.locals.user = null;
  }

  // Support query param transitions with clean URL redirect (e.g. /inbox?demo=true -> /inbox)
  if (event.url.searchParams.get('demo') === 'true') {
    event.cookies.delete('jobscanr_logged_out', flagCookie(event.url));
    event.cookies.set('jobscanr_demo_session', 'true', sessionCookie(event.url));
    throw redirect(303, event.url.pathname);
  }

  // Check if user is in demo mode or explicitly logged out
  const isDemoSession =
    event.cookies.get('jobscanr_demo_session') === 'true' || event.url.searchParams.get('demo') === 'true';
  const isLoggedOut =
    event.cookies.get('jobscanr_logged_out') === 'true' && event.url.searchParams.get('demo') !== 'true';

  // Allow bypass when explicitly configured for local mock prototype mode, or when in active demo session
  const mockAuth = (process.env.VITE_MOCK_AUTH === 'true' || isDemoSession) && !isLoggedOut;

  if (isLoggedOut) {
    event.locals.user = null;
  } else if ((mockAuth || isDemoSession) && !event.locals.user) {
    event.locals.user = {
      id: 'demo-user-id',
      email: 'stefan@example.com',
      app_metadata: {},
      user_metadata: { full_name: 'Stefan Ghimpu' },
      aud: 'authenticated',
      created_at: new Date().toISOString()
    } as any;
  }

  // Security headers on every response. frame-ancestors/X-Frame-Options: nobody may frame the app (it frames the
  // provider's live view, never the other way round). HSTS only over https, so local http dev is unaffected.
  event.setHeaders({
    'content-security-policy': "frame-ancestors 'none'",
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
    ...(event.url.protocol === 'https:' ? { 'strict-transport-security': 'max-age=15552000; includeSubDomains' } : {})
  });

  const pathname = event.url.pathname;
  // SvelteKit routes on the decoded path, so the gate must too (/%69nbox is /inbox).
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    decoded = pathname; // malformed escapes match no route either
  }
  // Today (/matches) and Applications merged into one Inbox (#141); old links and bookmarks still work.
  if (decoded === '/matches' || decoded === '/applications') {
    throw redirect(301, '/inbox');
  }
  const isProtected =
    [pathname, decoded].some((p) => p.startsWith('/inbox') || p.startsWith('/settings') || p.startsWith('/profile')) ||
    Boolean(event.route.id?.startsWith('/(app)'));

  if (isProtected && !event.locals.user && !mockAuth) {
    throw redirect(303, '/login');
  }

  // Redirect root to /inbox if authenticated, otherwise to /login
  if (pathname === '/') {
    if (event.locals.user || mockAuth) {
      throw redirect(303, '/inbox');
    } else {
      throw redirect(303, '/login');
    }
  }

  return resolve(event, {
    filterSerializedResponseHeaders(name) {
      return name === 'content-range' || name === 'x-supabase-api-version';
    }
  });
};
