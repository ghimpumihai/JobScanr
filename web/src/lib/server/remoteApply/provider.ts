// Remote browser providers for the apply spike (#129): Browserbase and Cloudflare Browser Run, chosen with
// REMOTE_APPLY_PROVIDER. Plain provider browsers: no stealth, no proxies, no captcha solving (constitution 1.5).
import { createHmac, timingSafeEqual } from 'node:crypto';
import Browserbase from '@browserbasehq/sdk';
import { chromium } from 'playwright-core';

/** How to reach a session over CDP. Headers carry credentials, so a Connection is never logged or stored. */
export interface Connection {
  url: string;
  headers?: Record<string, string>;
}

/** The browser window's size in CSS pixels: the user's view area, so the live view shows the page at 1:1. */
export interface ViewSize {
  width: number;
  height: number;
}

export interface RemoteProvider {
  readonly name: ProviderName;
  /** `size` sets the window where the provider takes it at creation; startSession also sizes the page itself. */
  create(size?: ViewSize): Promise<{ id: string; connection: Connection }>;
  /** How to reconnect to a running session, or null when it has ended. */
  connection(id: string): Promise<Connection | null>;
  /** Short-lived URL of the interactive live view; never stored or logged. */
  liveViewUrl(id: string): Promise<string>;
  release(id: string): Promise<void>;
  listRunning(): Promise<string[]>;
}

export const PROVIDERS = ['browserbase', 'cloudflare'] as const;
export type ProviderName = (typeof PROVIDERS)[number];
// Providers keep a session for 15 minutes: Browserbase's free plan allows no more.
export const PROVIDER_SECONDS = 15 * 60;
// The app ends sessions 2 minutes earlier, so its last check can still reach the page before the provider ends it.
export const SESSION_SECONDS = PROVIDER_SECONDS - 120;

export function getProvider(name: string = process.env.REMOTE_APPLY_PROVIDER || 'browserbase'): RemoteProvider {
  if (name === 'browserbase') return browserbase();
  if (name === 'cloudflare') return cloudflare();
  throw new Error(`Unknown remote apply provider: ${name}`);
}

type BrowserbaseFetch = NonNullable<ConstructorParameters<typeof Browserbase>[0]>['fetch'];

/** `fetchImpl` is for tests: the SDK otherwise uses its own HTTP client. */
export function browserbase(fetchImpl?: BrowserbaseFetch): RemoteProvider {
  const apiKey = process.env.BROWSERBASE_API_KEY;
  const projectId = process.env.BROWSERBASE_PROJECT_ID;
  if (!apiKey || !projectId) throw new Error('BROWSERBASE_API_KEY and BROWSERBASE_PROJECT_ID must be set');
  const bb = new Browserbase({ apiKey, fetch: fetchImpl });
  // Recording and logging off was accepted on the free plan (Task 0.3); REMOTE_APPLY_ALLOW_RECORDING=true turns it
  // back on if that ever changes, and pilot users must then be told.
  const recordingOff = process.env.REMOTE_APPLY_ALLOW_RECORDING !== 'true';
  return {
    name: 'browserbase',
    async create(size) {
      const browserSettings = { ...(recordingOff ? { recordSession: false, logSession: false } : {}), ...(size ? { viewport: size } : {}) };
      const s = await bb.sessions.create({
        projectId,
        keepAlive: true, // survives the disconnect between server actions
        // Frankfurt, not the default Oregon: the users and the roles are in Europe, and every scroll, frame and answer
        // write is a round trip to this browser (the live view lagged badly from Romania).
        region: 'eu-central-1',
        api_timeout: PROVIDER_SECONDS,
        ...(Object.keys(browserSettings).length ? { browserSettings } : {})
      });
      return { id: s.id, connection: { url: s.connectUrl } };
    },
    async connection(id) {
      const s = await bb.sessions.retrieve(id);
      return s.status === 'RUNNING' && s.connectUrl ? { url: s.connectUrl } : null;
    },
    async liveViewUrl(id) {
      return (await bb.sessions.debug(id, { expiresIn: SESSION_SECONDS })).debuggerFullscreenUrl;
    },
    async release(id) {
      await bb.sessions.update(id, { status: 'REQUEST_RELEASE', projectId });
    },
    async listRunning() {
      return (await bb.sessions.list({ status: 'RUNNING' })).map((s) => s.id);
    }
  };
}

export function cloudflare(): RemoteProvider {
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_BROWSER_RUN_TOKEN;
  if (!accountId || !token) throw new Error('CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_BROWSER_RUN_TOKEN must be set');
  const base = `https://api.cloudflare.com/client/v4/accounts/${accountId}/browser-run/devtools`;
  const headers = { Authorization: `Bearer ${token}` };
  const connectionFor = (id: string): Connection => ({ url: `${base.replace('https:', 'wss:')}/browser/${encodeURIComponent(id)}`, headers });

  async function api(path: string, method = 'GET'): Promise<Response> {
    const res = await fetch(`${base}${path}`, { method, headers });
    // The status only: a 429 means the free plan's daily minutes are used up.
    if (!res.ok) throw Object.assign(new Error(`Cloudflare Browser Run returned ${res.status}`), { status: res.status });
    return res;
  }
  async function listRunning(): Promise<string[]> {
    const body = await (await api('/session')).json();
    const sessions: any[] = Array.isArray(body) ? body : (body?.sessions ?? body?.result ?? []);
    return sessions.map((s) => (typeof s === 'string' ? s : (s.sessionId ?? s.id))).filter(Boolean);
  }

  return {
    name: 'cloudflare',
    async create() {
      // keep_alive: the session outlives each server action's connection. Recording is off unless asked for.
      const { sessionId } = await (await api(`/browser?keep_alive=${PROVIDER_SECONDS * 1000}`, 'POST')).json();
      return { id: sessionId, connection: connectionFor(sessionId) };
    },
    async connection(id) {
      return (await listRunning()).includes(id) ? connectionFor(id) : null;
    },
    async liveViewUrl(id) {
      // Cloudflare hands out live views over CDP, so this connects briefly; "tab" mode is the interactive one.
      const browser = await chromium.connectOverCDP(connectionFor(id).url, { headers }).catch((e) => {
        // A refused WebSocket only says 429 in its message; give it the status the quota handling looks for.
        throw /\b429\b/.test(String(e?.message)) ? Object.assign(new Error('Cloudflare Browser Run returned 429'), { status: 429 }) : e;
      });
      try {
        const context = browser.contexts()[0];
        const page = context?.pages().at(-1);
        if (!context || !page) throw new Error('no page in the session');
        const cdp = await context.newCDPSession(page);
        const { devtoolsFrontendUrl } = (await cdp.send('Cloudflare.getLiveView' as any, {
          mode: 'tab',
          expiresInMs: SESSION_SECONDS * 1000
        })) as { devtoolsFrontendUrl: string };
        return devtoolsFrontendUrl;
      } finally {
        await browser.close().catch(() => {});
      }
    },
    async release(id) {
      await api(`/browser/${encodeURIComponent(id)}`, 'DELETE');
    },
    listRunning
  };
}

/**
 * Users can write remote_apply_sessions.provider_session_id with their own Supabase session, and the server reaches a
 * provider session with its own account-wide credentials. So the server only acts on an id it has signed: a user
 * cannot sign an id they did not get from the provider. The key is REMOTE_APPLY_SESSION_SECRET, or, when that is
 * unset, the provider credentials the server already holds (never sent to the client).
 */
function signingKey(): string {
  const key =
    process.env.REMOTE_APPLY_SESSION_SECRET ||
    [process.env.BROWSERBASE_API_KEY, process.env.CLOUDFLARE_BROWSER_RUN_TOKEN].filter(Boolean).join('|');
  if (!key) throw new Error('no remote apply credentials are configured');
  return key;
}

/** Hex HMAC-SHA256 of `data` under the server's signing key. */
export function hmacHex(data: string): string {
  return createHmac('sha256', signingKey()).update(data).digest('hex');
}

export function signSession(rowId: number, provider: string, providerSessionId: string): string {
  return hmacHex(`${rowId}:${provider}:${providerSessionId}`);
}

/** True only for a provider session id this server signed for this row. */
export function isSignedSession(row: { id: number; provider: string; provider_session_id: string | null; provider_session_sig?: string | null }): boolean {
  if (!row.provider_session_id || !row.provider_session_sig) return false;
  try {
    const want = Buffer.from(signSession(row.id, row.provider, row.provider_session_id), 'hex');
    const got = Buffer.from(row.provider_session_sig, 'hex');
    return want.length === got.length && timingSafeEqual(want, got);
  } catch {
    return false;
  }
}
