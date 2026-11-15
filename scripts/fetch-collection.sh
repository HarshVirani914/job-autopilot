#!/usr/bin/env bash
# Downloads the newest collected set the Collect workflow made into
# runs/collected/collected.json.gz, for the nightly run's run_discovery.
#
# Runs on the host before the run starts, with Harsh's own gh login, so no GitHub
# token enters the Docker stack the agents use. When a collection is still queued or
# running (the 19:17 UTC one, if GitHub started it late), it waits for that one first,
# up to FETCH_WAIT_MINUTES (default 30), so the night gets the latest postings. When
# no set can be downloaded the old file is removed, and run_discovery reads every
# board itself (it does the same when the set is older than 12 hours).
#
# Usage: scripts/fetch-collection.sh [repository]   (default HarshVirani914/job-autopilot)

set -euo pipefail

repo="${1:-HarshVirani914/job-autopilot}"
wait_minutes="${FETCH_WAIT_MINUTES:-30}"
dest="$(cd "$(dirname "$0")/.." && pwd)/runs/collected"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

newest() { # status → id of the newest Collect run with that status, or nothing
  gh run list --repo "$repo" --workflow collect.yml --status "$1" --limit 1 \
    --json databaseId --jq '.[0].databaseId // empty' 2>/dev/null || true
}

deadline=$(( $(date +%s) + wait_minutes * 60 ))
while :; do
  pending="$(newest in_progress)"
  [ -n "$pending" ] || pending="$(newest queued)"
  [ -n "$pending" ] || break
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "Collect run $pending is still going after ${wait_minutes} minutes; using the newest finished set." >&2
    break
  fi
  echo "Waiting for Collect run $pending to finish…"
  sleep 30
done

mkdir -p "$dest"
run_id="$(newest success)"
if [ -n "$run_id" ] && gh run download "$run_id" --repo "$repo" --name collected-set --dir "$tmp"; then
  mv "$tmp/collected.json.gz" "$dest/collected.json.gz"
  echo "Downloaded the set of Collect run $run_id to $dest/collected.json.gz."
else
  rm -f "$dest/collected.json.gz"
  echo "No collected set could be downloaded; the run will read every board itself." >&2
fi
