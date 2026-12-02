import { sveltekit } from '@sveltejs/kit/vite';
import adapter from '@sveltejs/adapter-node';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [
    sveltekit({
      adapter: adapter(),
      alias: { $lib: 'src/lib' },
      // Scripts only from this app (Kit adds a nonce or hash for its own inline start-up script); no plugins, no
      // <base> rewrites. Styles, fonts and frames are left open: the live view is a provider iframe.
      csp: {
        mode: 'auto',
        directives: { 'script-src': ['self'], 'object-src': ['none'], 'base-uri': ['self'], 'frame-ancestors': ['none'] }
      }
    })
  ],
  envDir: '../',
  server: {
    port: 5173,
    // localhost only: with VITE_MOCK_AUTH in the shared .env, a LAN-reachable dev server would skip login.
    // Set VITE_DEV_HOST=true to expose it deliberately (WSL, containers).
    host: process.env.VITE_DEV_HOST === 'true'
  }
});
