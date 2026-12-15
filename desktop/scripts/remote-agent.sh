#!/bin/bash
# Start Remote v1's host agent (docs/remote-v1.md) on its own: a launchd user agent that keeps
# `node out/remote/agent.cjs run --server-data <botlingd data>` running while the user is logged in.
#
#   desktop/scripts/remote-agent.sh install [--server-data <dir>] [--agent <agent.cjs>] [--node <node>]
#   desktop/scripts/remote-agent.sh uninstall
#   desktop/scripts/remote-agent.sh status [--lines <n>]
#
# Defaults (flag > environment > default):
#   --server-data  $BOTLING_SERVER_DATA_DIR, else ~/Library/Application Support/Botling 3/server (the packaged app's
#                  botlingd folder, src/main/main.ts dataDir + src/main-v3/server-client.ts serverPaths)
#   --agent        $BOTLING_REMOTE_AGENT, else this checkout's out/remote/agent.cjs (`npm run build`). The packaged
#                  app's copy sits inside app.asar, which plain node cannot read, so the app ships none to use.
#   --node         $BOTLING_REMOTE_NODE, else `command -v node` (needs node:sqlite, Node >= 22.13)
# `install` needs the agent set up first (`agent.cjs init`, so <server data>/remote-v1/host.json exists); it replaces an
# installed copy. The log is ~/Library/Logs/Botling/remote-agent.log (0600). `uninstall` keeps the log and the agent's
# state (devices, room key); nothing here touches them.
set -euo pipefail

label=com.botling.remote-agent
plist="$HOME/Library/LaunchAgents/$label.plist"
log_dir="$HOME/Library/Logs/Botling"
log="$log_dir/remote-agent.log"
domain="gui/$(id -u)"
desktop=$(cd "$(dirname "$0")/.." && pwd)

die() { echo "remote-agent: $*" >&2; exit 1; }
usage() { sed -n '5,7p' "$0" | sed 's/^# *//' >&2; exit 2; }
# Escape a value for the plist's XML text.
xml() { local s=${1//&/&amp;}; s=${s//</&lt;}; s=${s//>/&gt;}; printf '%s' "$s"; }
loaded() { launchctl print "$domain/$label" >/dev/null 2>&1; }

command=${1:-}; [ $# -gt 0 ] && shift
server_data=${BOTLING_SERVER_DATA_DIR:-"$HOME/Library/Application Support/Botling 3/server"}
agent=${BOTLING_REMOTE_AGENT:-"$desktop/out/remote/agent.cjs"}
node=${BOTLING_REMOTE_NODE:-}
lines=20
while [ $# -gt 0 ]; do
  [ $# -ge 2 ] || die "$1 needs a value"
  case "$1" in
    --server-data) server_data=$2 ;;
    --agent) agent=$2 ;;
    --node) node=$2 ;;
    --lines) lines=$2 ;;
    *) usage ;;
  esac
  shift 2
done

case "$command" in
  install)
    [ -n "$node" ] || node=$(command -v node) || die "no node on PATH; give --node <path>"
    [ -f "$agent" ] || die "no agent at $agent (run \`npm run build\` in desktop/, or give --agent)"
    [ -d "$server_data" ] || die "no botlingd data folder at $server_data (give --server-data)"
    # Absolute paths: launchd starts the job with no PATH of the user's and / as its folder.
    node=$(cd "$(dirname "$node")" && pwd)/$(basename "$node")
    agent=$(cd "$(dirname "$agent")" && pwd)/$(basename "$agent")
    server_data=$(cd "$server_data" && pwd)
    [ -f "$server_data/remote-v1/host.json" ] || die "not set up: run first
  $node $agent init --server-data \"$server_data\" --name <host name> --relay wss://<relay>/ws"

    mkdir -p "$log_dir" "$(dirname "$plist")"
    chmod 700 "$log_dir"
    (umask 077; touch "$log")
    chmod 600 "$log"
    if loaded; then
      launchctl bootout "$domain/$label"
      # bootout returns before launchd has dropped the job; bootstrap too soon fails with "5: Input/output error".
      for _ in 1 2 3 4 5 6 7 8 9 10; do loaded || break; sleep 0.5; done
    fi
    cat >"$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$node")</string>
    <string>$(xml "$agent")</string>
    <string>run</string>
    <string>--server-data</string>
    <string>$(xml "$server_data")</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$server_data")</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>Umask</key><integer>63</integer>
  <key>StandardOutPath</key><string>$(xml "$log")</string>
  <key>StandardErrorPath</key><string>$(xml "$log")</string>
</dict>
</plist>
EOF
    plutil -lint "$plist" >/dev/null
    launchctl bootstrap "$domain" "$plist"
    echo "installed $label: $node $agent run --server-data $server_data"
    echo "log: $log    status: $0 status"
    ;;
  uninstall)
    if loaded; then launchctl bootout "$domain/$label"; echo "stopped $label"; fi
    if [ -f "$plist" ]; then rm "$plist"; echo "removed $plist"; fi
    echo "kept $log and the agent's state (devices, room key)"
    ;;
  status)
    if [ -f "$plist" ]; then echo "plist: $plist"; else echo "plist: not installed"; fi
    if loaded; then
      info=$(launchctl print "$domain/$label")
      state=$(printf '%s\n' "$info" | awk -F' = ' '/^\tstate = /{print $2; exit}')
      pid=$(printf '%s\n' "$info" | awk -F' = ' '/^\tpid = /{print $2; exit}')
      last=$(printf '%s\n' "$info" | awk -F' = ' '/^\tlast exit code = /{print $2; exit}')
      echo "launchd: loaded, ${state:-unknown}${pid:+ (pid $pid)}${last:+, last exit $last}"
    else
      echo "launchd: not loaded"
    fi
    if [ -f "$log" ]; then echo "--- $log (last $lines lines)"; tail -n "$lines" "$log"; fi
    ;;
  *) usage ;;
esac
