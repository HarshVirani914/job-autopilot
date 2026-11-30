#!/usr/bin/env bash
# Menu bar item for SwiftBar (https://swiftbar.app): a dot that shows whether the Otium
# services run, with Open dashboard, Go silent, Stop the run and Stop everything in its menu.
# `otium menubar install` copies this file into SwiftBar's plugin folder with the two
# placeholders below filled in; the 10s in the file name is how often SwiftBar refreshes it.
# It reads the pid files in runs/services and asks the dashboard for the run, nothing else.
# A menu action runs this same file with __do: it leaves a marker while the command works, so the
# menu shows "Starting..." with its items disabled until the command ends, and the marker is
# ignored after three minutes in case the command was killed.

ROOT="__ROOT__"
ACTION_PATH="__NODE_DIR__:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PATH="$ACTION_PATH:$PATH"
services="${AUTOPILOT_SERVICES_DIR:-$ROOT/runs/services}"

# SwiftBar runs a menu action in its own environment, not this script's, so PATH goes in
# through env (a short PATH without spaces, which SwiftBar's line format cannot hold); without it the otium command does not find node and nothing happens.
# act <label> <otium arguments...>
act() {
  local out="bash=/usr/bin/env param1=PATH=$ACTION_PATH param2=$0 param3=__do" i=4 a
  for a in "$@"; do out="$out param$i=$a"; i=$((i + 1)); done
  echo "$out terminal=false refresh=true"
}

marker="$services/menubar-busy"
if [ "$1" = "__do" ]; then
  label="$2"; shift 2
  mkdir -p "$services"
  echo "$label $(date +%s)" > "$marker"
  open -g "swiftbar://refreshplugin?name=otium" 2>/dev/null
  "$ROOT/otium" "$@" >/dev/null 2>&1
  rm -f "$marker"
  exit 0
fi

busy=""
if [ -f "$marker" ]; then
  read -r busy_label busy_at < "$marker"
  [ -n "$busy_at" ] && [ $(( $(date +%s) - busy_at )) -lt 180 ] && busy="$busy_label"
fi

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

if [ -n "$busy" ]; then
  echo "◐ Otium: ${busy//_/ }... | color=#d98a00"
  echo "---"
  echo "${busy//_/ }, this can take a minute | disabled=true"
  echo "Start the services | disabled=true"
  echo "Stop the run | disabled=true"
  echo "Stop everything | disabled=true"
  exit 0
fi

if [ -z "$running" ]; then
  echo "○ Otium | color=#8a8f98"
  echo "---"
  echo "Stopped"
  echo "Start the services | $(act Starting start)"
  exit 0
fi

title="● Otium"
if curl -s -m 1 http://127.0.0.1:6090/api/status 2>/dev/null | grep -q '"run":{[^}]*"status":"running"'; then
  title="● Otium: run going"
fi
# Silent mode (pipeline.yml, notifications): the switch the Settings page and `otium quiet` also set.
silent=""
if curl -s -m 1 http://127.0.0.1:6090/api/settings 2>/dev/null | grep -q '"silent":true'; then
  silent=1
  title="$title, silent"
fi
echo "$title | color=#ff4d1f"
echo "---"
echo "Running:$running"
echo "Open the dashboard | href=http://127.0.0.1:6090/"
echo "---"
if [ -n "$silent" ]; then
  echo "Notify me again | $(act Turning_silence_off quiet off)"
else
  echo "Go silent (no notifications) | $(act Turning_silence_on quiet on)"
fi
echo "---"
echo "Stop the run | $(act "Stopping_the_run" run stop)"
echo "Stop everything | $(act Stopping stop)"
