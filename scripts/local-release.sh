#!/usr/bin/env bash
# Local-only release (nothing public): server, mod, APK.  Usage: scripts/local-release.sh [--dry-run] <x.y.z.n>
# Doesn't restart Relay (that kills the sessions it runs): prints the command for it at the end.
set -euo pipefail
DRY=; [[ ${1:-} == --dry-run ]] && { DRY=1; shift; }
V=${1:?usage: $0 [--dry-run] <x.y.z.n>}
[[ $V =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || { echo "version must be 4-part, e.g. 0.1.45.26" >&2; exit 1; }
REPO=$(cd "$(dirname "$0")/.." && pwd)
DATA=~/.local/share/relay
OUT=$REPO/release/relay-server
run() { echo "+ $*"; [[ -n $DRY ]] || "$@"; }

# Mod: the copy Claude Code loads (installed_plugins.json), not just the repo's plugin.json version, else Relay would see
# a newer BUILD that no session can load. A marketplace update replaces that copy: hence the warning.
MODV=$(node -p "require('$REPO/mod/relay-bridge/.claude-plugin/plugin.json').version")
MODDIR=$(node -p "try { require(process.env.HOME + '/.claude/plugins/installed_plugins.json').plugins['relay-bridge@relay'][0].installPath } catch { '' }")
MODDIR=${MODDIR:-~/.claude/plugins/cache/relay/relay-bridge/$MODV}
[[ $(basename "$MODDIR") == "$MODV" ]] || echo "WARNING: installed mod is $(basename "$MODDIR"), repo plugin.json is $MODV (a marketplace update?)" >&2

run bash -c "cd '$REPO/web' && npm run build"
run bash -c "cd '$REPO/server' && node bundle.mjs '${V%.*}'"
run sed -i -E "s/\"version\": *\"[^\"]*\"/\"version\": \"$V\"/" "$OUT/version.json"
run sed -i -E "s/^var VERSION = \"[^\"]*\";/var VERSION = \"$V\";/" "$OUT/server.mjs"
run rm -rf "$DATA/versions/$V"
run cp -r "$OUT" "$DATA/versions/$V"

if cmp -s "$REPO/mod/relay-bridge/hooks/register.tsx" "$MODDIR/hooks/register.tsx"; then echo "mod unchanged"
else
  run cp "$MODDIR/hooks/register.tsx" "$MODDIR/hooks/register.tsx.bak"
  run cp "$REPO/mod/relay-bridge/hooks/register.tsx" "$MODDIR/hooks/register.tsx"
fi

run sed -i -E "s/versionName = \"[^\"]*\"/versionName = \"$V\"/" "$REPO/android/app/build.gradle.kts"
run bash -c "cd '$REPO/android' && ./gradlew -q assembleRelease"
run mkdir -p ~/relay-builds
run cp "$REPO/android/app/build/outputs/apk/release/app-release.apk" ~/relay-builds/relay-$V.apk
# ponytail: only the version bump is committed, so unrelated work in progress isn't swept into "Local build".
run git -C "$REPO" commit -m "Local build $V" android/app/build.gradle.kts

# The launcher's state: try V, falling back to the last good one.
echo "+ current.json: version $V, tries 0, good/previous = its current good"
[[ -n $DRY ]] || V=$V F=$DATA/current.json node -e "const { V, F } = process.env, c = require(F);
  require('fs').writeFileSync(F, JSON.stringify({ version: V, tries: 0, bad: [], good: c.good, previous: c.good }, null, 2) + '\\n')"

run bash -c "cd '$REPO/server' && npx tsx src/signed.ts ~/relay-builds/relay-$V.apk"
echo "Restart Relay when nothing it runs needs to live (it kills Relay-run sessions):"
echo "  systemd-run --user --on-active=25 systemctl --user restart relay"
