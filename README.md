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

## Android app

**Download the latest APK:** https://github.com/AhmadHanif12/relay/releases/latest/download/relay.apk

Native Kotlin + Jetpack Compose client in `android/` (same API).

```bash
cd android && ./gradlew :app:assembleRelease   # needs JDK 17+, ANDROID_HOME=~/Android/Sdk
```

The server serves the latest release build at https://alienware.tail26f3eb.ts.net/relay.apk,
so the phone (on the tailnet) can download and sideload it directly.

## Add another machine

On any Linux box with Node 20+, Tailscale and Claude Code (logged in):

```bash
gh repo clone AhmadHanif12/relay ~/relay && bash ~/relay/deploy/install.sh
```

It builds Relay, installs the `relay` systemd user service, runs `tailscale serve --bg 8787`
and prints the machine's URL. Add that URL in the app under Machines.
