/** Options for the app's own flag cookies. SvelteKit defaults to Secure except on http://localhost, which locks out
 * http://127.0.0.1 (WebKit drops the cookie); follow the actual protocol instead. Set and delete must use the same flag. */
export const flagCookie = (url: URL) => ({ path: '/', secure: url.protocol === 'https:' });

export const sessionCookie = (url: URL) => ({
  ...flagCookie(url),
  httpOnly: true,
  sameSite: 'lax' as const,
  maxAge: 60 * 60 * 24 * 7
});
