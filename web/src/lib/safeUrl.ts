/** Only http(s) URLs may become an href; scraped job URLs are third-party data. Anything else becomes '#'. */
export function safeHttpUrl(value: string | null | undefined): string {
  if (!value) return '#';
  try {
    const { protocol } = new URL(value);
    return protocol === 'http:' || protocol === 'https:' ? value : '#';
  } catch {
    return '#';
  }
}

/** A path on this origin, or /inbox. Parsed the way a browser will, so tabs, newlines and backslashes cannot hide a host. */
export function sameSitePath(raw: string | null, origin: string): string {
  if (!raw || !raw.startsWith('/') || /[\u0000-\u0020\\\u007f]/.test(raw)) return '/inbox';
  try {
    const target = new URL(raw, origin);
    return target.origin === origin ? `${target.pathname}${target.search}${target.hash}` : '/inbox';
  } catch {
    return '/inbox';
  }
}
