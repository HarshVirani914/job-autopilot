#!/usr/bin/env bash
# Downloads the newest collected set the Collect workflow made into
# runs/collected/collected.json.gz, for the nightly run's run_discovery.
#
# Runs on the host before the run starts, with Harsh's own gh login, so no GitHub
# token enters the Docker stack the agents use. When no set can be downloaded the
# old file is removed, and run_discovery reads every board itself (it does the same
# when the set is older than 12 hours).
#
# Usage: scripts/fetch-collection.sh [repository]   (default HarshVirani914/job-autopilot)

set -euo pipefail

repo="${1:-HarshVirani914/job-autopilot}"
dest="$(cd "$(dirname "$0")/.." && pwd)/runs/collected"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

mkdir -p "$dest"
run_id=$(gh run list --repo "$repo" --workflow collect.yml --status success --limit 1 \
  --json databaseId --jq '.[0].databaseId // empty' || true)

if [ -n "$run_id" ] && gh run download "$run_id" --repo "$repo" --name collected-set --dir "$tmp"; then
  mv "$tmp/collected.json.gz" "$dest/collected.json.gz"
  echo "Downloaded the set of Collect run $run_id to $dest/collected.json.gz."
else
  rm -f "$dest/collected.json.gz"
  echo "No collected set could be downloaded; the run will read every board itself." >&2
fi
