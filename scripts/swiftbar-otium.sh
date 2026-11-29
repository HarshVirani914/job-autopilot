#!/usr/bin/env bash
# Menu bar item for SwiftBar (https://swiftbar.app): a dot that shows whether the Otium
# services run, with Open dashboard, Stop the run and Stop everything in its menu.
# `otium menubar install` copies this file into SwiftBar's plugin folder with the two
# placeholders below filled in; the 10s in the file name is how often SwiftBar refreshes it.
# It reads the pid files in runs/services and asks the dashboard for the run, nothing else.

ROOT="__ROOT__"
ACTION_PATH="__NODE_DIR__:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH="$ACTION_PATH:$PATH"
services="${AUTOPILOT_SERVICES_DIR:-$ROOT/runs/services}"

# SwiftBar runs a menu action in its own environment, not this script's, so PATH goes in
# through env (a short PATH without spaces, which SwiftBar's line format cannot hold); without it the otium command does not find node and nothing happens.
act() {
  local out="bash=/usr/bin/env param1=PATH=$ACTION_PATH param2=$ROOT/otium" i=3 a
  for a in "$@"; do out="$out param$i=$a"; i=$((i + 1)); done
  echo "$out terminal=false refresh=true"
}

alive() {
  local f="$services/$1.pid" pid
  [ -f "$f" ] || return 1
  pid="$(cat "$f")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null
}

running=""
for name in pipeline browser review hermes; do
  alive "$name" && running="$running $name"
done

if [ -z "$running" ]; then
  echo "○ Otium | color=#8a8f98"
  echo "---"
  echo "Stopped"
  echo "Start the services | $(act start)"
  exit 0
fi

title="● Otium"
if curl -s -m 1 http://127.0.0.1:6090/api/status 2>/dev/null | grep -q '"run":{[^}]*"status":"running"'; then
  title="● Otium: night running"
fi
echo "$title | color=#ff4d1f"
echo "---"
echo "Running:$running"
echo "Open the dashboard | href=http://127.0.0.1:6090/"
echo "---"
echo "Stop the run | $(act run stop)"
echo "Stop everything | $(act stop)"
