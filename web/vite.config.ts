import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [sveltekit()],
  envDir: '../',
  server: {
    port: 5173,
    // localhost only: with VITE_MOCK_AUTH in the shared .env, a LAN-reachable dev server would skip login.
    // Set VITE_DEV_HOST=true to expose it deliberately (WSL, containers).
    host: process.env.VITE_DEV_HOST === 'true'
  }
});
