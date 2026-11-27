# Relay

Phone PWA for driving Claude Code sessions on this workstation. One Node process
(Fastify + Claude Agent SDK + SQLite) on `127.0.0.1:8787`, exposed only through
`tailscale serve` at https://alienware.tail26f3eb.ts.net. Requests whose
`Tailscale-User-Login` header isn't the machine owner's login get 403.

Sessions run the installed, logged-in `~/.local/bin/claude` (no API key) with
`settingSources: ['user', 'project']`, so skills, memory and plugins load.

## Run

```bash
npm install
npm run build
systemctl --user restart relay      # unit: deploy/relay.service (symlinked into ~/.config/systemd/user)
journalctl --user -u relay -f
```

One-time: `ln -s ~/Projects/relay/deploy/relay.service ~/.config/systemd/user/ && systemctl --user enable --now relay`
and `tailscale serve --bg 8787`.

Dev: `npm run dev -w web` (Vite on :5173, proxies to :8787 and adds the owner header).

Data: `~/.local/share/relay/relay.db` (`sessions`, append-only `events`).
