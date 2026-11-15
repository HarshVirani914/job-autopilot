#!/usr/bin/env bash
# Store the LISA API key in the macOS login Keychain so it never appears in a
# command line, shell history, or a file on disk.
#
# Usage:  bash scripts/lisa-key-setup.sh
# The key is typed at a hidden prompt (macOS asks twice to confirm).
set -euo pipefail

SERVICE="job-autopilot.lisa"

echo "Paste the NEW LISA API key at the hidden prompt below (it will ask twice)."
security add-generic-password -U -a "$USER" -s "$SERVICE" -l "job-autopilot LISA API key" -w

if security find-generic-password -s "$SERVICE" -w >/dev/null 2>&1; then
  echo "Stored in the login Keychain as service '$SERVICE'. Readback OK."
else
  echo "Readback failed: the key was not stored." >&2
  exit 1
fi
