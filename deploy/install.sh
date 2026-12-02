#!/usr/bin/env bash
# Relay installer for Linux and macOS. Installs what's missing, builds Relay, runs it as a
# background service and exposes it to your phone over Tailscale.
#
#   curl -fsSL https://github.com/AhmadHanif12/relay/releases/latest/download/install.sh | bash
#
# Run it again to update. Remove the service:  ... | bash -s -- --uninstall
# Env overrides: RELAY_DIR (default ~/relay), RELAY_REF (git tag/branch; default: newest release), PORT (macOS), CLAUDE_BIN.
#
# Linux: Relay listens on a Unix socket only you (and Tailscale, as root) can open, so other accounts on this
# computer can't reach it. macOS: loopback port (the Tailscale app can't open sockets in your home folder).
set -euo pipefail

REPO=https://github.com/AhmadHanif12/relay.git
APK=https://github.com/AhmadHanif12/relay/releases/latest/download/relay.apk
DATA=$HOME/.local/share/relay
UNIT=$HOME/.config/systemd/user/relay.service
PLIST=$HOME/Library/LaunchAgents/com.relay.server.plist
OS=$(uname -s)
USER=${USER:-$(id -un)}
STEP=0

step() { STEP=$((STEP + 1)); printf '\n\033[1;34m==> Step %d/7: %s\033[0m\n' "$STEP" "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[33m    ! %s\033[0m\n' "$*"; }
die() {
  printf '\n\033[1;31mRelay install stopped: %s\033[0m\n' "$1" >&2
  shift
  for line in "$@"; do printf '  %s\n' "$line" >&2; done
  printf '\nWhen that is sorted, run the same install command again; it picks up where it left off.\n' >&2
  exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
as_root() { if [ "$(id -u)" = 0 ]; then "$@"; else sudo "$@"; fi; }
pause() { read -r -p "    $1" _ || true; }   # no terminal -> returns immediately
node_ok() { have node && node -e 'process.exit(+process.versions.node.split(".")[0] >= 20 ? 0 : 1)'; }
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null; }
ts() { "$TS" "$@"; }

find_tailscale() {
  TS=$(command -v tailscale || true)
  [ -z "$TS" ] && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ] && TS=/Applications/Tailscale.app/Contents/MacOS/Tailscale
  [ -n "$TS" ]
}

# The tailnet HTTPS port `tailscale serve` maps to target $1; with "free", else the first free one of 8443..8450.
serve_port() {
  have node || return 0
  ts serve status --json 2>/dev/null | node -e '
    let s = ""; process.stdin.on("data", (d) => (s += d)).on("end", () => {
      let st = {}; try { st = JSON.parse(s || "{}"); } catch {}
      const [want, mode] = process.argv.slice(1);
      for (const [k, v] of Object.entries(st.Web || {}))
        if (Object.values(v.Handlers || {}).some((h) => h.Proxy === want)) return console.log(k.split(":").pop());
      if (mode === "free") for (let p = 8443; p <= 8450; p++) if (!(st.TCP || {})[p]) return console.log(p);
    });' "$1" "${2:-}"
}
preview_target() { if [ "$OS" = Linux ]; then echo "unix:$DATA/relay-preview.sock"; else echo "http://127.0.0.1:$(cat "$DATA/preview-port" 2>/dev/null)"; fi; }

stop_nohup() {
  local pid
  pid=$(cat "$DATA/relay.pid" 2>/dev/null || true)
  # Only ever stop our own previous Relay process, never anything else.
  if [ -n "$pid" ] && [[ $(ps -p "$pid" -o command= 2>/dev/null) == *server/dist/index.js* ]]; then kill "$pid"; fi
  rm -f "$DATA/relay.pid"
}

# Relay 0.1.34+ restarts itself once nothing is running (state.json "drain":true): an update then never interrupts
# a reply, workflow or background agent. Older versions don't, and are restarted right away.
drains() {
  local pid
  pid=$(grep -o '"pid":[0-9]*' "$DATA/state.json" 2>/dev/null | grep -o '[0-9]*$') || return 1
  grep -q '"drain":true' "$DATA/state.json" && [[ $(ps -p "$pid" -o command= 2>/dev/null) == *server/dist/index.js* ]]
}
restart_when_idle() {
  touch "$DATA/restart-when-idle"
  info "Relay is updated. It switches to the new version as soon as nothing is running,"
  info "so replies, workflows and background agents in progress are not interrupted."
}
warn_busy() {
  local n
  n=$(grep -o '"busy":[0-9]*' "$DATA/state.json" 2>/dev/null | grep -o '[0-9]*$') || return 0
  [ "${n:-0}" -gt 0 ] && warn "Restarting Relay now stops $n running session(s)."
  rm -f "$DATA/restart-when-idle"
}

uninstall() {
  echo "Removing the Relay background service..."
  if [ "$OS" = Darwin ]; then
    launchctl bootout "gui/$(id -u)/com.relay.server" 2>/dev/null || true
    rm -f "$PLIST"
  elif [ -e "$UNIT" ]; then
    systemctl --user disable --now relay.service 2>/dev/null || true
    rm -f "$UNIT"
    systemctl --user daemon-reload 2>/dev/null || true
  fi
  stop_nohup
  if find_tailscale; then
    { if [ "$OS" = Linux ]; then as_root "$TS" serve --https=443 off; else ts serve --https=443 off; fi; } 2>/dev/null || warn "could not remove the Tailscale Serve mapping; run: tailscale serve reset"
    hp=$(serve_port "$(preview_target)")
    if [ -n "$hp" ]; then { if [ "$OS" = Linux ]; then as_root "$TS" serve --https="$hp" off; else ts serve --https="$hp" off; fi; } 2>/dev/null || warn "could not remove the previews mapping; run: tailscale serve --https=$hp off"; fi
  fi
  echo "Done. Your sessions and settings are kept in $DATA and the code in ${RELAY_DIR:-$HOME/relay}."
  echo "To delete those too:  rm -rf \"$DATA\" \"${RELAY_DIR:-$HOME/relay}\""
}

main() {
  # When piped from curl, stdin is the script itself; read answers and passwords from the keyboard instead.
  if (exec </dev/tty) 2>/dev/null; then exec </dev/tty; fi
  export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
  case "$OS" in Linux | Darwin) ;; *) die "this installer is for Linux and macOS (found $OS)." "On Windows use deploy/install.ps1 (see the README)." ;; esac
  if [ "${1:-}" = --uninstall ]; then uninstall; return; fi
  if [ "$(id -u)" != 0 ] && ! have sudo; then die "this computer has no 'sudo' command." "Install sudo or run the installer as an administrator."; fi

  echo "Installing Relay. You may be asked for your computer password (it's for installing software; nothing is shown as you type)."

  # ---------------------------------------------------------------------------------------------
  step "Checking git, curl and Node.js 20+"
  if [ "$OS" = Darwin ]; then
    if ! have brew; then
      info "Installing Homebrew (the standard macOS package manager)..."
      /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)" ||
        die "Homebrew failed to install." "Install it from https://brew.sh, then run this again."
      for b in /opt/homebrew/bin/brew /usr/local/bin/brew; do [ -x "$b" ] && eval "$("$b" shellenv)"; done
      have brew || die "Homebrew installed but can't be found." "Close this window, open a new Terminal and run the install command again."
      # Make brew available in future Terminal windows too.
      grep -qs 'brew shellenv' "$HOME/.zprofile" || echo "eval \"\$($(command -v brew) shellenv)\"" >>"$HOME/.zprofile"
    fi
    have git && node_ok || brew install node git || die "could not install Node.js and git with Homebrew." "Run 'brew doctor' and fix what it reports."
  else
    pkgs=()
    have git || pkgs+=(git)
    have curl || pkgs+=(curl ca-certificates)
    if have apt-get; then
      [ ${#pkgs[@]} -gt 0 ] && { as_root apt-get update && as_root apt-get install -y "${pkgs[@]}"; }
      # Distro Node is often too old; NodeSource provides current releases.
      if ! node_ok; then
        curl -fsSL https://deb.nodesource.com/setup_22.x | as_root bash - && as_root apt-get install -y nodejs
      fi
    elif have dnf; then
      node_ok || pkgs+=(nodejs npm)
      [ ${#pkgs[@]} -gt 0 ] && as_root dnf install -y "${pkgs[@]}"
      if ! node_ok; then
        curl -fsSL https://rpm.nodesource.com/setup_22.x | as_root bash - && as_root dnf install -y nodejs
      fi
    elif have pacman; then
      node_ok || pkgs+=(nodejs npm)
      [ ${#pkgs[@]} -gt 0 ] && as_root pacman -Sy --needed --noconfirm "${pkgs[@]}"
    elif have zypper; then
      [ ${#pkgs[@]} -gt 0 ] && as_root zypper --non-interactive install "${pkgs[@]}"
      node_ok || as_root zypper --non-interactive install nodejs22 npm22 || as_root zypper --non-interactive install nodejs npm
    elif [ ${#pkgs[@]} -gt 0 ] || ! node_ok; then
      die "couldn't find a package manager I know (apt, dnf, pacman, zypper)." "Install git, curl and Node.js 20 or newer yourself (https://nodejs.org), then run this again."
    fi
  fi
  have git || die "git is still missing." "Install git with your system's software manager, then run this again."
  node_ok || die "Node.js 20 or newer is needed (found: $(node -v 2>/dev/null || echo none))." "Install it from https://nodejs.org, then run this again."
  have npm || die "npm (comes with Node.js) is missing." "Install the 'npm' package or Node.js from https://nodejs.org, then run this again."
  info "git $(git --version | cut -d' ' -f3), Node $(node -v)"

  # ---------------------------------------------------------------------------------------------
  step "Setting up Tailscale (the private network your phone uses to reach this computer)"
  if ! find_tailscale; then
    info "Installing Tailscale..."
    if [ "$OS" = Darwin ]; then
      brew install --cask tailscale-app || brew install --cask tailscale || die "could not install Tailscale." "Install it from https://tailscale.com/download/mac, then run this again."
    else
      curl -fsSL https://tailscale.com/install.sh | sh || die "could not install Tailscale." "Install it from https://tailscale.com/download/linux, then run this again."
    fi
    find_tailscale || die "Tailscale installed but its command can't be found." "Open a new terminal and run the install command again."
  fi
  if ! ts status >/dev/null 2>&1; then
    if [ "$OS" = Darwin ]; then
      open -a Tailscale 2>/dev/null || true
      info "The Tailscale app is opening. Click its icon in the menu bar (top right), choose 'Log in',"
      info "sign in in the browser, and allow any VPN / system extension prompts macOS shows."
      info "Use the SAME account you will use on your phone. Waiting for you to log in..."
    else
      if [[ $(ts status 2>&1) == *"failed to connect"* ]]; then as_root systemctl enable --now tailscaled 2>/dev/null || true; fi
      info "Tailscale needs you to log in. A link will appear below: open it in any browser and sign in"
      info "with the SAME account you will use on your phone. This continues once you're logged in."
      as_root "$TS" up || true
    fi
    for _ in $(seq 300); do ts status >/dev/null 2>&1 && break; sleep 2; done
    ts status >/dev/null 2>&1 || die "Tailscale is not logged in yet." "Open Tailscale, log in, then run this again."
  fi
  if [ "$OS" = Darwin ] && ! have tailscale; then
    # The Mac app's CLI isn't on PATH; Relay calls `tailscale`, so give it a wrapper (symlinks don't work for the app).
    mkdir -p "$DATA/bin"
    printf '#!/bin/sh\nexec %s "$@"\n' "$TS" >"$DATA/bin/tailscale"
    chmod +x "$DATA/bin/tailscale"
  fi
  info "Tailscale is connected."

  # ---------------------------------------------------------------------------------------------
  step "Checking Claude Code"
  CLAUDE=${CLAUDE_BIN:-$(command -v claude || echo "$HOME/.local/bin/claude")}
  if [ ! -x "$CLAUDE" ]; then
    info "Installing Claude Code..."
    curl -fsSL https://claude.ai/install.sh | bash || die "could not install Claude Code." "See https://docs.claude.com/en/docs/claude-code/setup, then run this again."
    CLAUDE=$HOME/.local/bin/claude
    [ -x "$CLAUDE" ] || die "Claude Code installed but $CLAUDE is missing." "Open a new terminal and run the install command again."
  fi
  has_auth_cmd() { grep -qE '^ +auth ' <<<"$("$CLAUDE" --help 2>/dev/null)"; }
  claude_logged_in() {
    # `claude auth status` is the source of truth (catches expired/revoked logins and macOS Keychain logins).
    if has_auth_cmd; then
      grep -q '"loggedIn": *true' <<<"$("$CLAUDE" auth status 2>/dev/null)"
    else # older Claude Code without `auth`: try a tiny prompt
      perl -e 'alarm 90; exec @ARGV' "$CLAUDE" -p "say ok" --max-turns 1 </dev/null >/dev/null 2>&1
    fi
  }
  info "Checking that Claude Code is logged in..."
  tries=0
  until claude_logged_in; do
    tries=$((tries + 1))
    [ -t 0 ] && [ $tries -le 3 ] || die "Claude Code is not logged in." "Open a terminal, type: claude auth login" "log in with your Claude account, then run this again."
    if has_auth_cmd; then
      info "Claude Code is not logged in. A browser will open (or a link will show): log in with your Claude account."
      pause "Press Enter to start the login... "
      (cd "$HOME" && "$CLAUDE" auth login) || true
    else
      info "Claude Code needs you to log in once. It will open now: follow its steps to log in,"
      info "then type /exit (or press Ctrl+C twice) to come back here."
      pause "Press Enter to open Claude Code... "
      (cd "$HOME" && "$CLAUDE") || true
    fi
  done
  info "Claude Code is ready ($CLAUDE)."

  # ---------------------------------------------------------------------------------------------
  step "Downloading and building Relay"
  CHECKOUT=
  if [ -n "${RELAY_DIR:-}" ]; then
    DIR=$RELAY_DIR
  elif [ -f "${BASH_SOURCE[0]:-}" ] && grep -qs '"name": "relay"' "$(dirname "${BASH_SOURCE[0]}")/../package.json"; then
    DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd); CHECKOUT=1   # run from a developer checkout: build it as it is
  else
    DIR=$HOME/relay
  fi
  if [ -n "$CHECKOUT" ]; then
    info "Using the code in $DIR as it is."
  else
    if [ -d "$DIR/.git" ]; then
      info "Updating $DIR..."
      git -C "$DIR" fetch --tags --force --quiet origin || die "could not download updates from GitHub." "Check your internet connection and run this again."
    elif [ -e "$DIR" ] && [ -n "$(ls -A "$DIR")" ]; then
      die "$DIR already exists and isn't a Relay download." "Move or rename it, or choose another folder: RELAY_DIR=~/somewhere-else"
    else
      git clone --quiet "$REPO" "$DIR" || die "could not download Relay from GitHub." "Check your internet connection and run this again."
    fi
    # Install a published release, not whatever is on the main branch right now.
    REF=${RELAY_REF:-$(git -C "$DIR" tag -l 'v*' --sort=-v:refname | head -1)}
    REF=${REF:-origin/main}
    git -C "$DIR" -c advice.detachedHead=false checkout --quiet "$REF" ||
      die "could not switch $DIR to $REF (it has local changes)." "Move that folder away (or delete it) and run this again."
    info "Relay version: $REF"
  fi
  cd "$DIR"
  if ! npm ci --no-audit --no-fund; then
    # better-sqlite3 normally downloads a prebuilt binary; if there's none for this system it compiles one.
    warn "Installing compiler tools and retrying..."
    if [ "$OS" = Darwin ]; then
      xcode-select --install 2>/dev/null || true
      info "If a window asked to install 'command line developer tools', click Install and wait for it to finish."
      for _ in $(seq 180); do xcode-select -p >/dev/null 2>&1 && break; sleep 5; done
    elif have apt-get; then as_root apt-get install -y build-essential python3
    elif have dnf; then as_root dnf install -y gcc-c++ make python3
    elif have pacman; then as_root pacman -S --needed --noconfirm base-devel python
    elif have zypper; then as_root zypper --non-interactive install gcc-c++ make python3
    fi
    npm ci --no-audit --no-fund || die "installing Relay's components failed (see the messages above)." "Check your internet connection and run this again. If it keeps failing, open an issue at https://github.com/AhmadHanif12/relay/issues with the output."
  fi
  npm run build || die "building Relay failed (see the messages above)." "Open an issue at https://github.com/AhmadHanif12/relay/issues with the output."

  # ---------------------------------------------------------------------------------------------
  step "Choosing where Relay listens"
  mkdir -p "$DATA"
  SOCK=
  if [ "$OS" = Linux ]; then SOCK=$DATA/relay.sock; PORT=; info "Relay will listen on $SOCK (private to you)."
  elif [ -n "${PORT:-}" ]; then :
  elif [ -s "$DATA/port" ]; then PORT=$(cat "$DATA/port")
  elif [ -e "$UNIT" ] || [ -e "$PLIST" ]; then   # older install without a port file: keep its port
    PORT=$(grep -ho 'PORT[=<>/a-z]*[0-9]\{2,5\}' "$UNIT" "$PLIST" 2>/dev/null | grep -o '[0-9]*$' | head -1 || true)
    PORT=${PORT:-8787}
  else
    PORT=8787
    while port_busy "$PORT"; do PORT=$((PORT + 1)); done   # never touch whatever is using a port
  fi
  if [ -z "$SOCK" ]; then echo "$PORT" >"$DATA/port"; info "Relay will use port $PORT."; fi
  LISTEN=$([ -n "$SOCK" ] && echo "RELAY_SOCKET=$SOCK" || echo "PORT=$PORT")
  # Previews of dev servers get a listener of their own (a second socket, or the next port).
  if [ -n "$SOCK" ]; then PLISTEN="RELAY_PREVIEW_SOCKET=$DATA/relay-preview.sock"
  else
    if [ -s "$DATA/preview-port" ]; then PPORT=$(cat "$DATA/preview-port")
    else PPORT=$((PORT + 1)); while [ "$PPORT" = "$PORT" ] || port_busy "$PPORT"; do PPORT=$((PPORT + 1)); done; fi
    echo "$PPORT" >"$DATA/preview-port"
    PLISTEN="RELAY_PREVIEW_PORT=$PPORT"
  fi

  # ---------------------------------------------------------------------------------------------
  step "Starting Relay in the background (it will also start when the computer boots)"
  NODE=$(command -v node)
  SVC_PATH="$DATA/bin:$(dirname "$CLAUDE"):$(dirname "$NODE"):$(dirname "$TS"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  if [ "$OS" = Darwin ]; then
    LOG=$DATA/relay.log
    mkdir -p "$(dirname "$PLIST")"
    OLD_PLIST=$(cat "$PLIST" 2>/dev/null || true)
    cat >"$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.relay.server</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>server/dist/index.js</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PORT</key><string>$PORT</string>
    <key>RELAY_PREVIEW_PORT</key><string>$PPORT</string>
    <key>CLAUDE_BIN</key><string>$CLAUDE</string>
    <key>NODE_ENV</key><string>production</string>
    <key>PATH</key><string>$SVC_PATH</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
    if [ "$OLD_PLIST" = "$(cat "$PLIST")" ] && launchctl print "gui/$(id -u)/com.relay.server" >/dev/null 2>&1 && drains; then
      restart_when_idle   # launchd (KeepAlive) starts it again when it exits
    else
      warn_busy
      launchctl bootout "gui/$(id -u)/com.relay.server" 2>/dev/null || true
      for _ in 1 2 3 4 5; do launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null && break; sleep 1; done
      launchctl print "gui/$(id -u)/com.relay.server" >/dev/null 2>&1 ||
        die "macOS refused to start the Relay service." "Log out and back in, then run this again."
    fi
  elif have systemctl && systemctl --user show-environment >/dev/null 2>&1; then
    LOG="journalctl --user -u relay -f"
    mkdir -p "$(dirname "$UNIT")"
    rm -f "$UNIT" # may be a symlink into a checkout; don't write through it
    cat >"$UNIT" <<UNIT
[Unit]
Description=Relay - phone UI for Claude Code sessions
After=network-online.target

[Service]
WorkingDirectory=$DIR
ExecStart=$NODE server/dist/index.js
Environment=NODE_ENV=production $LISTEN $PLISTEN CLAUDE_BIN=$CLAUDE
Environment=PATH=$SVC_PATH
Restart=on-failure
RestartSec=3
# Long-running Claude children belong to the service; stop them with it.
KillMode=control-group

[Install]
WantedBy=default.target
UNIT
    systemctl --user daemon-reload
    systemctl --user enable relay.service
    if systemctl --user is-active -q relay.service && drains; then
      restart_when_idle   # systemd (Restart=on-failure) starts it again; a changed unit applies then too
    else
      warn_busy
      systemctl --user restart relay.service || die "the Relay service failed to start." "See why with: journalctl --user -u relay -e"
    fi
    # Keep running after logout and start at boot without logging in.
    if [[ $(loginctl show-user "$USER" -p Linger 2>/dev/null) != *yes* ]]; then
      loginctl enable-linger "$USER" 2>/dev/null || as_root loginctl enable-linger "$USER" ||
        warn "Relay will stop when you log out. To fix: sudo loginctl enable-linger $USER"
    fi
  else
    LOG=$DATA/relay.log
    warn "This system has no systemd user services (e.g. WSL1 or a container), so Relay runs with nohup."
    warn "It will NOT restart by itself after a reboot; run this installer again to start it."
    warn_busy
    stop_nohup
    env "$LISTEN" "$PLISTEN" CLAUDE_BIN="$CLAUDE" NODE_ENV=production PATH="$SVC_PATH" nohup "$NODE" server/dist/index.js >>"$LOG" 2>&1 </dev/null &
    echo $! >"$DATA/relay.pid"
  fi

  # ---------------------------------------------------------------------------------------------
  step "Making Relay reachable from your phone (Tailscale Serve)"
  out=$DATA/serve.out
  TARGET=$([ -n "$SOCK" ] && echo "unix:$SOCK" || echo "$PORT")
  [ -n "$SOCK" ] && info "Tailscale needs administrator rights to serve a private socket; you may be asked for your password."
  for attempt in 1 2 3 4 5 6; do
    # Output is shown live: if Serve isn't enabled yet, Tailscale prints a link and may wait for it.
    if [ -n "$SOCK" ]; then as_root "$TS" serve --bg "$TARGET" 2>&1 | tee "$out" && break
    else
      ts serve --bg "$TARGET" 2>&1 | tee "$out" && break
      if grep -qi 'access denied' "$out"; then as_root "$TS" serve --bg "$TARGET" && break; fi
    fi
    url=$(grep -o 'https://login.tailscale.com[^ ]*' "$out" | head -1 || true)
    [ $attempt = 6 ] && die "Tailscale Serve could not be turned on." "Run this to see why:  sudo tailscale serve --bg $TARGET"
    if [ -n "$url" ]; then
      info "Your Tailscale network needs 'Serve' switched on (one time). Open this link, click Enable:"
      info "    $url"
    fi
    pause "Press Enter to try again... "
    sleep 5
  done
  for _ in $(seq 60); do
    if [ -n "$SOCK" ]; then code=$(curl -s -o /dev/null -w '%{http_code}' --unix-socket "$SOCK" http://localhost/ || true)
    else code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/" || true); fi
    [ "$code" != 000 ] && break   # any answer (even 403 "not the owner") means it's up
    sleep 1
  done
  [ "$code" != 000 ] || die "Relay didn't start answering on ${SOCK:-port $PORT}." "Look at the log for the reason: $LOG"
  # Previews: one fixed tailnet HTTPS port (8443, or the next free up to 8450) for Relay's preview listener. Optional.
  PTARGET=$(preview_target)
  HP=$(serve_port "$PTARGET" free)
  if [ -z "$HP" ]; then warn "Previews stay off: no free Tailscale Serve port in 8443-8450."
  elif { if [ -n "$SOCK" ]; then as_root "$TS" serve --bg --https="$HP" "$PTARGET"; else ts serve --bg --https="$HP" "$PTARGET" || as_root "$TS" serve --bg --https="$HP" "$PTARGET"; fi; } >/dev/null 2>&1
  then info "Previews of your dev servers are on port $HP (only you, only on your tailnet)."
  else warn "Previews stay off. To turn them on later:  $([ -n "$SOCK" ] && echo 'sudo ')tailscale serve --bg --https=$HP $PTARGET"; fi
  URL=https://$(ts status --json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))')

  cat <<DONE

  ┌───────────────────────────────────────────────────────────────────────────┐
    Relay is installed and running!

    This computer's address:   $URL

    1. On your phone, install Tailscale and log in with the same account.
    2. Install the Relay Android app:
         $APK
    3. In the app: Machines > Add machine > paste the address above.

    Logs: $LOG
    Update: run the install command again.  Remove: add --uninstall.
  └───────────────────────────────────────────────────────────────────────────┘
DONE
  if have qrencode; then qrencode -t ANSIUTF8 "$URL"; fi
}

main "$@"; exit
