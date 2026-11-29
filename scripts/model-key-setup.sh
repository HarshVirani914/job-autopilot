#!/usr/bin/env bash
# Store the model API key in the macOS login Keychain so it never appears in a
# command line, shell history, or a file on disk.
#
# Usage:  bash scripts/model-key-setup.sh
# The key is typed at a hidden prompt (macOS asks twice to confirm).
set -euo pipefail

SERVICE="otium.model"

echo "Paste the NEW model API key at the hidden prompt below (it will ask twice)."
security add-generic-password -U -a "$USER" -s "$SERVICE" -l "otium model API key" -w

if security find-generic-password -s "$SERVICE" -w >/dev/null 2>&1; then
  echo "Stored in the login Keychain as service '$SERVICE'. Readback OK."
else
  echo "Readback failed: the key was not stored." >&2
  exit 1
fi
