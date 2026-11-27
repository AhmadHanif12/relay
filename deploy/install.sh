#!/usr/bin/env bash
# Install Relay on this machine: build, run as a systemd user service, expose on the tailnet.
# Usage: bash deploy/install.sh            (from a checkout)
#        RELAY_DIR=~/relay bash install.sh (clones the repo there first; needs `gh auth login` or git creds)
set -euo pipefail
REPO=${RELAY_REPO:-https://github.com/AhmadHanif12/relay.git}
DIR=${RELAY_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." 2>/dev/null && pwd)}
PORT=${PORT:-8787}

say() { printf '\033[1m==> %s\033[0m\n' "$*"; }
die() { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

command -v node >/dev/null || die "need Node.js 20+ (https://nodejs.org or your package manager)"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 20 ] || die "need Node.js 20+, have $(node -v)"
command -v tailscale >/dev/null || die "need Tailscale installed and logged in (https://tailscale.com/download)"
tailscale status >/dev/null 2>&1 || die "tailscale is not up; run: sudo tailscale up"
CLAUDE=${CLAUDE_BIN:-$(command -v claude || echo "$HOME/.local/bin/claude")}
[ -x "$CLAUDE" ] || die "need Claude Code installed and logged in (curl -fsSL https://claude.ai/install.sh | bash, then run claude once)"

if [ ! -f "$DIR/package.json" ]; then
  say "Cloning $REPO into $DIR"
  if command -v gh >/dev/null; then gh repo clone "$REPO" "$DIR"; else git clone "$REPO" "$DIR"; fi
fi
cd "$DIR"

say "Installing and building (server + web)"
npm ci --no-audit --no-fund
npm run build

say "Installing systemd user service"
UNIT=~/.config/systemd/user/relay.service
mkdir -p "$(dirname "$UNIT")"
cat > "$UNIT" <<UNIT
[Unit]
Description=Relay - phone UI for Claude Code sessions
After=network-online.target

[Service]
WorkingDirectory=$DIR
ExecStart=$(command -v node) server/dist/index.js
Environment=NODE_ENV=production PORT=$PORT CLAUDE_BIN=$CLAUDE
Environment=PATH=$(dirname "$CLAUDE"):$(dirname "$(command -v node)"):/usr/local/bin:/usr/bin:/bin
Restart=on-failure
RestartSec=3
KillMode=control-group

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now relay.service
# Keep running after logout / across reboots without a login.
loginctl enable-linger "$USER" 2>/dev/null || sudo -n loginctl enable-linger "$USER" 2>/dev/null || \
  echo "note: run 'sudo loginctl enable-linger $USER' so Relay survives logout"

say "Exposing on the tailnet"
if ! tailscale serve --bg "$PORT" 2>/dev/null; then
  sudo -n tailscale serve --bg "$PORT" 2>/dev/null || {
    echo "Run this once (Tailscale may ask you to enable Serve in the admin console):"
    echo "  sudo tailscale set --operator=$USER && tailscale serve --bg $PORT"
  }
fi

for _ in $(seq 30); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 0.5; done
URL=$(tailscale status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log("https://"+JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')
say "Relay is up: $URL"
echo "In the Relay app: Machines > Add machine > paste $URL"
