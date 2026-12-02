import { createSupabaseServerClient, isSupabaseConfigured } from '$lib/supabase/server';
import { flagCookie, sessionCookie } from '$lib/cookies';
import { redirect } from '@sveltejs/kit';
import type { Handle } from '@sveltejs/kit/hooks';
import { bucketFor, take } from '$lib/server/rateLimit';

const SLOW_DOWN = 'Too many requests. Wait a minute and try again.';

/** 429; a form action gets the failure shape SvelteKit's client reads, so the page shows the message. */
function tooMany(retryAfter: number, isAction: boolean): Response {
  const headers = { 'retry-after': String(retryAfter) };
  if (!isAction) return new Response(SLOW_DOWN, { status: 429, headers: { ...headers, 'content-type': 'text/plain; charset=utf-8' } });
  // `data` is devalue's encoding of { error: SLOW_DOWN }.
  return Response.json({ type: 'failure', status: 429, data: JSON.stringify([{ error: 1 }, SLOW_DOWN]) }, { status: 429, headers });
}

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

  // Rate limits: per signed-in account, else per IP (behind a proxy, set adapter-node's ADDRESS_HEADER/XFF_DEPTH,
  // or every visitor shares the proxy's address). Sign-in requests always count per IP.
  const action = event.request.method === 'POST' ? [...event.url.searchParams.keys()].find((k) => k.startsWith('/'))?.slice(1) : undefined;
  const bucket = bucketFor(event.request.method, event.url.pathname, action);
  let ip = 'unknown';
  try {
    ip = event.getClientAddress();
  } catch {
    // no address (tests): all such requests share one bucket
  }
  const retryAfter = take(bucket, bucket === 'auth' || !event.locals.user ? `ip:${ip}` : `user:${event.locals.user.id}`);
  if (retryAfter) return tooMany(retryAfter, event.request.headers.has('x-sveltekit-action'));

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
      email: 'alex@example.com',
      app_metadata: {},
      user_metadata: { full_name: 'Alex Morgan' },
      aud: 'authenticated',
      created_at: new Date().toISOString()
    } as any;
  }

  // Security headers on every response. X-Frame-Options: nobody may frame the app (it frames the provider's live
  // view, never the other way round); pages also get Kit's CSP (vite.config.ts), which a CSP set here would replace.
  // HSTS only over https, so local http dev is unaffected.
  event.setHeaders({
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
