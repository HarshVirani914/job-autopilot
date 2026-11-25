#!/bin/bash
# On-demand start (#105). launchd holds the stack's usual ports (scripts/autopilot.sh
# on-demand install) and runs this once per connection, inetd style: stdin and stdout are
# the connection. When the service behind the port is not up, the first connection starts
# the whole stack (`scripts/autopilot.sh up --on-demand`, one at a time through a lock
# directory) and every connection waits for it; then the bytes are relayed to the
# service's own port with nc. Nothing of ours runs while the stack is down.
set -u
back="${1:?the service port}"
root="$(cd "$(dirname "$0")/.." && pwd -P)"
services="$root/runs/services"
answers() { /usr/bin/nc -z 127.0.0.1 "$back" >/dev/null 2>&1; }

if ! answers; then
  mkdir -p "$services"
  lock="$services/on-demand.lock"
  # A lock left by a start that died: older than 3 minutes.
  if [ -d "$lock" ] && [ -n "$(find "$lock" -maxdepth 0 -mmin +3 2>/dev/null)" ]; then rmdir "$lock" 2>/dev/null; fi
  if mkdir "$lock" 2>/dev/null; then
    "$root/scripts/autopilot.sh" up --on-demand >>"$services/on-demand.log" 2>&1 </dev/null
    rmdir "$lock" 2>/dev/null
  fi
  for _ in $(seq 1 240); do answers && break; sleep 0.5; done
  answers || exit 1
fi
exec /usr/bin/nc 127.0.0.1 "$back"
