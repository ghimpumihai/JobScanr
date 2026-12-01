// Consent to a remote fill (#129): the Inbox dialog names what is shared and who runs the browser. Agreeing is a POST
// from that dialog, which returns this token; starting a session needs it. A link from another site, or a page that
// starts a fill on load, cannot have one: it is signed by the server for this user and this role and expires.
import { timingSafeEqual } from 'node:crypto';
import { hmacHex } from './provider';

const MAX_AGE_MS = 10 * 60 * 1000;

export function consentToken(authUserId: string, roleId: number, now = Date.now()): string {
  return `${now}.${hmacHex(`consent:${authUserId}:${roleId}:${now}`)}`;
}

export function hasConsent(authUserId: string, roleId: number, token: string | null | undefined, now = Date.now()): boolean {
  const [issued, sig] = (token ?? '').split('.');
  const at = Number(issued);
  if (!sig || !Number.isInteger(at) || at > now || now - at > MAX_AGE_MS) return false;
  try {
    const want = Buffer.from(hmacHex(`consent:${authUserId}:${roleId}:${at}`), 'hex');
    const got = Buffer.from(sig, 'hex');
    return want.length === got.length && timingSafeEqual(want, got);
  } catch {
    return false;
  }
}
