import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

// Dev proxy adds the tailnet identity header the server requires (prod gets it from `tailscale serve`):
// RELAY_OWNER, or this machine's Tailscale login.
function owner() {
  if (process.env.RELAY_OWNER) return process.env.RELAY_OWNER;
  try { const s = JSON.parse(execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8' })); return s.User[s.Self.UserID].LoginName as string; }
  catch { return ''; }
}
const headers = { 'Tailscale-User-Login': owner() };
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    proxy: {
      '/api': { target: 'http://127.0.0.1:8787', headers },
      '/ws': { target: 'ws://127.0.0.1:8787', ws: true, headers },
    },
  },
});
