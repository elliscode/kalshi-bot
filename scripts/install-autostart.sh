#!/usr/bin/env bash
# Makes the server (dashboard + scheduler) start automatically at login as a macOS launchd agent,
# restarted if it exits. Modelled on android-on-kaios/scripts/install-autostart.sh.
#
#   ./scripts/install-autostart.sh              install (or reinstall) and start it now
#   ./scripts/install-autostart.sh --uninstall  stop it and remove it
#
# Node comes from nvm (the version in .nvmrc). launchd doesn't load your shell profile, so the
# absolute path to that node binary is written into the agent; re-run this after upgrading Node.
#
# Caddy: if android-on-kaios's Caddy already runs on this Mac, add this project's site block to
# that Caddyfile instead (one Caddy owns port 443). Otherwise pass --with-caddy to also install a
# Caddy agent for ./Caddyfile.
#
# Logs go to logs/*.log. Login codes appear in logs/server.log (tail -f logs/server.log).
# Agents only run while you're logged in, so turn on automatic login.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO="$(pwd)"
AGENTS_DIR="${LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}"
# Named after this folder, so separate clones (e.g. kalshi-bot for paper and kalshi-bot-live for
# live) install separate services: com.elliscode.kalshi-bot.server, com.elliscode.kalshi-bot-live.server
INSTANCE="$(basename "$REPO" | tr -c 'A-Za-z0-9.-\n' '-')"
LABEL_PREFIX="com.elliscode.$INSTANCE"
DOMAIN="gui/$(id -u)"
NAMES="server"
if [ "${1:-}" = "--with-caddy" ]; then NAMES="server caddy"; fi

unload() {
  for name in server caddy; do
    launchctl bootout "$DOMAIN/$LABEL_PREFIX.$name" 2>/dev/null || true
  done
}

if [ "${1:-}" = "--uninstall" ]; then
  unload
  for name in server caddy; do rm -f "$AGENTS_DIR/$LABEL_PREFIX.$name.plist"; done
  echo "Autostart removed."
  exit 0
fi

# Resolve node through nvm using .nvmrc.
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
# shellcheck disable=SC1091
[ -s "$NVM_DIR/nvm.sh" ] || { echo "nvm not found at $NVM_DIR" >&2; exit 1; }
. "$NVM_DIR/nvm.sh"
NODE="$(nvm which "$(cat .nvmrc)")" || { echo "Run: nvm install $(cat .nvmrc)" >&2; exit 1; }
echo "Using node $NODE"
TOOL_PATH="$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

mkdir -p "$AGENTS_DIR" "$REPO/logs"

# write_agent <name> <program> [args...]
write_agent() {
  local name=$1
  shift
  local args=""
  for a in "$@"; do args+="    <string>$a</string>"$'\n'; done
  cat > "$AGENTS_DIR/$LABEL_PREFIX.$name.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL_PREFIX.$name</string>
  <key>ProgramArguments</key>
  <array>
$args  </array>
  <key>WorkingDirectory</key>
  <string>$REPO</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$TOOL_PATH</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$REPO/logs/$name.log</string>
  <key>StandardErrorPath</key>
  <string>$REPO/logs/$name.log</string>
</dict>
</plist>
PLIST
  plutil -lint -s "$AGENTS_DIR/$LABEL_PREFIX.$name.plist"
}

write_agent server "$NODE" "$REPO/src/cli.ts" serve
if [[ " $NAMES " == *" caddy "* ]]; then
  CADDY=$(command -v caddy) || { echo "Not found: caddy (brew install caddy)" >&2; exit 1; }
  write_agent caddy "$CADDY" run --config "$REPO/Caddyfile"
fi

if [ -n "${NO_LOAD:-}" ]; then
  echo "Wrote agents to $AGENTS_DIR (not loaded)."
  exit 0
fi

unload
for name in $NAMES; do
  launchctl bootstrap "$DOMAIN" "$AGENTS_DIR/$LABEL_PREFIX.$name.plist"
done
echo "Autostart installed and started as $LABEL_PREFIX.server. Logs: $REPO/logs/ (login codes: tail -f logs/server.log)"
echo "Restart later with: launchctl kickstart -k $DOMAIN/$LABEL_PREFIX.server"
echo "Stop any copy you started by hand (npm start) first, or it will clash on the port."
