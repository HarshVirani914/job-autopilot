#!/usr/bin/env bash
# Menu bar item for SwiftBar (https://swiftbar.app): a dot that shows whether the Otium
# services run, with Open dashboard, Stop the run and Stop everything in its menu.
# `otium menubar install` copies this file into SwiftBar's plugin folder with the two
# placeholders below filled in; the 10s in the file name is how often SwiftBar refreshes it.
# It reads the pid files in runs/services and asks the dashboard for the run, nothing else.

ROOT="__ROOT__"
export PATH="__NODE_DIR__:/opt/homebrew/bin:/usr/local/bin:$PATH"
services="${AUTOPILOT_SERVICES_DIR:-$ROOT/runs/services}"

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
  echo "Start the services | bash=$ROOT/otium param1=start terminal=true refresh=true"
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
echo "Stop the run | bash=$ROOT/otium param1=run param2=stop terminal=false refresh=true"
echo "Stop everything | bash=$ROOT/otium param1=stop terminal=false refresh=true"
