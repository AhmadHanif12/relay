# Contributing

Bug reports and pull requests are welcome. For anything security related, see [SECURITY.md](SECURITY.md).

## Layout

| Path | What |
|---|---|
| `server/` | Node + Fastify. Runs Claude Code sessions with the Claude Agent SDK, stores them in SQLite, streams them over WebSockets. |
| `server/src/index.ts` | HTTP/WebSocket API and the request guard (owner, origin, host). |
| `server/src/runner.ts` | One Claude Code process per live session: prompts, approvals, sub-session tools. |
| `server/src/db.ts` | `sessions` and the append-only `events` log (`~/.local/share/relay/relay.db`). |
| `web/` | React web app (also installable on iPhone as a home-screen app), served by the server. |
| `android/` | Native Kotlin + Jetpack Compose app. Same API as the web app. |
| `deploy/` | Installers for Linux/macOS (`install.sh`) and Windows (`install.ps1`). |
| `server/src/update.ts`, `server/launcher.mjs` | Self-update: signed release bundle (`server/bundle.mjs`) in `~/.local/share/relay/versions/`, rollback on failed start. |

## Developing

Needs Node 22.13+, a logged-in `claude`, and Tailscale.

```bash
npm install
npm run build
npm test -w server
```

**Run a second server next to your real one** (your live sessions keep running):

```bash
cd server
env -u RELAY_SOCKET RELAY_DATA=/tmp/relay-dev PORT=8789 npx tsx src/index.ts   # never share the real server's socket
sudo tailscale serve --bg --https=8443 http://127.0.0.1:8789   # reach it from your phone at https://<machine>.<tailnet>.ts.net:8443
sudo tailscale serve --https=8443 off                          # when done
```

(`sudo` because the real server is served from a socket, which only root may change.) Restarting the real `relay` service ends every running session, including any you are using to work on Relay.

**Web:** `npm run dev -w web` (Vite on :5173, proxies to :8787 with your Tailscale login as the owner header).

**Android:** `cd android && ./gradlew :app:testReleaseUnitTest :app:assembleRelease` (JDK 17+, `ANDROID_HOME`).
Without signing settings the release APK is signed with your debug key, which is fine for testing.

## Releases

1. Bump `versionCode` and `versionName` in `android/app/build.gradle.kts`.
2. Build and test (above). Release signing reads `relay.signing.storeFile`, `relay.signing.password` and
   `relay.signing.alias` from `~/.gradle/gradle.properties` (never commit keys).
3. Tag `vX.Y.Z`, push, and create the GitHub release with these assets (stable names, so the
   `releases/latest/download/...` links keep working): `relay.apk`, `install.sh`, `install.ps1`,
   `Install-Relay.cmd`, `Install-Relay.command`.
