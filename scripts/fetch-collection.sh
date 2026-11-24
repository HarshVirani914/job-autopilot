#!/usr/bin/env bash
# Downloads the newest collected set the Collect workflow made into
# runs/collected/collected.json.gz, for the nightly run's run_discovery.
#
# Runs on the host before the run starts, with the user's own gh login, so no GitHub
# token reaches the processes the agents use. GitHub starts scheduled runs late or
# drops them, so the launcher cannot count on one having landed just before 22:00:
#
# 1. When a Collect run is queued or running, it waits for it.
# 2. Otherwise, when the newest successful run started FETCH_MAX_AGE_HOURS (default 3)
#    or more hours ago, or there is none, it starts one (gh workflow run; dispatched
#    runs start within a minute) and waits for that. A collection takes about 5 minutes.
# 3. It waits at most FETCH_WAIT_MINUTES (default 30) in all, then downloads the newest
#    successful set.
#
# FETCH_DISPATCH=0 skips step 2. When no set can be downloaded the old file is removed,
# and the launcher reads the boards on the Mac (it does the same when the set is older
# than 12 hours).
#
# Usage: scripts/fetch-collection.sh [owner/repository]   (default: this checkout's GitHub repository)

set -euo pipefail

repo="${1:-$(gh repo view --json nameWithOwner -q .nameWithOwner)}"
wait_minutes="${FETCH_WAIT_MINUTES:-30}"
max_age_hours="${FETCH_MAX_AGE_HOURS:-3}"
dispatch="${FETCH_DISPATCH:-1}"
dest="$(cd "$(dirname "$0")/.." && pwd)/runs/collected"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

newest() { # status → id of the newest Collect run with that status, or nothing
  gh run list --repo "$repo" --workflow collect.yml --status "$1" --limit 1 \
    --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true
}

pending() { # id of a queued or running Collect run, or nothing
  local id
  id="$(newest in_progress)"
  [ -n "$id" ] || id="$(newest queued)"
  echo "$id"
}

newest_age_hours() { # whole hours since the newest successful run started, or nothing
  gh run list --repo "$repo" --workflow collect.yml --status success --limit 1 \
    --json createdAt --jq '.[0] // empty | (now - (.createdAt | fromdateiso8601)) / 3600 | floor' 2>/dev/null || true
}

deadline=$(( $(date +%s) + wait_minutes * 60 ))

if [ "$dispatch" = 1 ] && [ -z "$(pending)" ]; then
  age="$(newest_age_hours)"
  if [ -z "$age" ] || [ "$age" -ge "$max_age_hours" ]; then
    echo "The newest collected set is ${age:-?} hours old; starting a Collect run."
    if gh workflow run collect.yml --repo "$repo" >/dev/null; then
      # The dispatched run takes a few seconds to be listed.
      for _ in $(seq 1 24); do
        [ -z "$(pending)" ] || break
        sleep 5
      done
    else
      echo "Could not start a Collect run; using the newest finished set." >&2
    fi
  fi
fi

while :; do
  run="$(pending)"
  [ -n "$run" ] || break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Collect run $run is still going after ${wait_minutes} minutes; using the newest finished set." >&2
    break
  fi
  echo "Waiting for Collect run $run to finish…"
  sleep 30
done

mkdir -p "$dest"
run_id="$(newest success)"
if [ -n "$run_id" ] && gh run download "$run_id" --repo "$repo" --name collected-set --dir "$tmp"; then
  mv "$tmp/collected.json.gz" "$dest/collected.json.gz"
  echo "Downloaded the set of Collect run $run_id to $dest/collected.json.gz."
else
  rm -f "$dest/collected.json.gz"
  echo "No collected set could be downloaded; the launcher reads the boards on this Mac." >&2
fi
