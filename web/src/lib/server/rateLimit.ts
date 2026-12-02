// Per-client request limits, fixed one-minute windows.
// shortcut: counts live in this process's memory, so they reset on restart and are per instance; move them to a
// shared store (Redis, a Postgres table) before running more than one web server.

const WINDOW_MS = 60_000;

/** Requests per minute for each kind of request; see `bucketFor`. */
export const LIMITS = {
  auth: 10, // sign-in, sign-out, the OAuth callback: per IP, they come before an account is known
  fetch: 30, // the live description, which calls the employer's job board
  heavy: 10, // CV upload, starting a remote fill, a redraft (Groq)
  default: 300 // everything else, including the 3 s remote-fill poll (20 a minute)
} as const;
export type Bucket = keyof typeof LIMITS;

const hits = new Map<string, { count: number; resetAt: number }>();

/** The bucket a request counts against. `action` is a form action name (`?/remoteStart` -> remoteStart). */
export function bucketFor(method: string, path: string, action: string | undefined): Bucket {
  if (path.startsWith('/auth/') || (path === '/login' && method === 'POST')) return 'auth';
  if (path === '/inbox/description') return 'fetch';
  if (method === 'POST' && (action === 'uploadCv' || action === 'remoteStart' || action === 'remoteRedraft')) return 'heavy';
  return 'default';
}

/** Counts one request for `key` in `bucket`. Returns 0 when allowed, else the seconds until the window resets. */
export function take(bucket: Bucket, key: string, now = Date.now()): number {
  if (hits.size > 10_000) for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  const id = `${bucket}:${key}`;
  let entry = hits.get(id);
  if (!entry || entry.resetAt <= now) hits.set(id, (entry = { count: 0, resetAt: now + WINDOW_MS }));
  entry.count += 1;
  return entry.count > LIMITS[bucket] ? Math.ceil((entry.resetAt - now) / 1000) : 0;
}

/** For tests. */
export function resetRateLimits() {
  hits.clear();
}
