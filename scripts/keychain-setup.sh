#!/usr/bin/env bash
# Store the Job Autopilot secrets in the macOS login Keychain so they never appear
# in a command line, shell history, or a file on disk. The launcher reads them back
# from here (spec: "Secrets and the vault").
#
# Usage:
#   bash scripts/keychain-setup.sh lisa        # paste the LISA API key at a hidden prompt
#   bash scripts/keychain-setup.sh mailflare   # paste the Mailflare MCP key at a hidden prompt
#   bash scripts/keychain-setup.sh vault       # generate a new age identity for the vault
#   bash scripts/keychain-setup.sh guard       # generate the leak-check guard key, set it as the
#                                              # Actions secret COLLECTION_GUARD_KEY, rebuild the guard
#   bash scripts/keychain-setup.sh gateway     # generate the password Hermes.app signs in to the
#                                              # containerised gateway with, and its session secret
#   bash scripts/keychain-setup.sh vnc         # generate the noVNC password for the browser container
#   bash scripts/keychain-setup.sh status      # show which entries exist (never the values)
#
# Pasted keys use `security ... -w` with no value, so macOS prompts (twice) and the
# key never reaches argv. The generated vault key goes to `security -i` on stdin.
set -euo pipefail

ACCOUNT="$USER"
SVC_LISA="job-autopilot.lisa"
SVC_MAILFLARE="job-autopilot.mailflare"
SVC_VAULT="job-autopilot.vault"
SVC_GUARD="job-autopilot.collection-guard"
SVC_GATEWAY="job-autopilot.gateway"
SVC_GATEWAY_SESSION="job-autopilot.gateway-session"
SVC_VNC="job-autopilot.vnc"

exists() { security find-generic-password -a "$ACCOUNT" -s "$1" >/dev/null 2>&1; }

readback() {
  if security find-generic-password -a "$ACCOUNT" -s "$1" -w >/dev/null 2>&1; then
    echo "Stored in the login Keychain as service '$1'. Readback OK."
  else
    echo "Readback failed: '$1' was not stored." >&2
    exit 1
  fi
}

store_pasted() { # service, label, what
  echo "Paste the $3 at the hidden prompt below (macOS asks twice)."
  security add-generic-password -U -a "$ACCOUNT" -s "$1" -l "$2" -w
  readback "$1"
}

case "${1:-}" in
  lisa)
    store_pasted "$SVC_LISA" "job-autopilot LISA API key" "NEW LISA API key"
    ;;
  mailflare)
    store_pasted "$SVC_MAILFLARE" "job-autopilot Mailflare MCP key (read-only, one mailbox)" "Mailflare MCP key"
    ;;
  vault)
    command -v age-keygen >/dev/null || { echo "age-keygen not found. Install it first: brew install age" >&2; exit 1; }
    if exists "$SVC_VAULT" && [ "${2:-}" != "--replace" ]; then
      echo "A vault key already exists. Replacing it makes any existing vault unreadable." >&2
      echo "Run again with --replace only if no vault has been created with it yet." >&2
      exit 1
    fi
    IDENTITY="$(age-keygen 2>/dev/null | grep '^AGE-SECRET-KEY-')"
    [ -n "$IDENTITY" ] || { echo "age-keygen produced no key." >&2; exit 1; }
    printf 'add-generic-password -U -a "%s" -s "%s" -l "job-autopilot vault age identity" -w "%s"\n' \
      "$ACCOUNT" "$SVC_VAULT" "$IDENTITY" | security -i >/dev/null
    unset IDENTITY
    readback "$SVC_VAULT"
    echo "Public recipient (safe to share): $(security find-generic-password -a "$ACCOUNT" -s "$SVC_VAULT" -w | age-keygen -y)"
    ;;
  guard)
    # The key the leak check hashes Harsh's personal terms with (collection-guard.json).
    # Generated once and kept here; --replace makes a new one. Either way it is set as
    # the Actions secret and the guard is rebuilt from the profile with it.
    profile="${PROFILE:-../Resumes/profile/personal_profile.yml}"
    if ! exists "$SVC_GUARD" || [ "${2:-}" = "--replace" ]; then
      KEY="$(openssl rand -hex 32)"
      printf 'add-generic-password -U -a "%s" -s "%s" -l "job-autopilot collection guard key" -w "%s"\n' \
        "$ACCOUNT" "$SVC_GUARD" "$KEY" | security -i >/dev/null
      unset KEY
      readback "$SVC_GUARD"
    fi
    security find-generic-password -a "$ACCOUNT" -s "$SVC_GUARD" -w | tr -d '\n' | gh secret set COLLECTION_GUARD_KEY
    AUTOPILOT_GUARD_KEY="$(security find-generic-password -a "$ACCOUNT" -s "$SVC_GUARD" -w)" \
      npm run -s collect -- guard --profile "$profile"
    echo "Commit collection-guard.json; the Collect workflow checks with the same key."
    ;;
  gateway)
    # The username/password sign-in of `hermes serve` in the agent container (#20), and
    # the secret that signs its sessions so a restart keeps Hermes.app signed in. Both
    # generated here; scripts/autopilot.sh passes them to the agent container only.
    for svc in "$SVC_GATEWAY" "$SVC_GATEWAY_SESSION" "$SVC_VNC"; do
      if exists "$svc" && [ "${2:-}" != "--replace" ]; then
        echo "  $svc: present (run again with --replace for a new one)"
        continue
      fi
      VALUE="$(openssl rand -hex 32)"
      printf 'add-generic-password -U -a "%s" -s "%s" -l "job-autopilot gateway sign-in" -w "%s"\n' \
        "$ACCOUNT" "$svc" "$VALUE" | security -i >/dev/null
      unset VALUE
      readback "$svc"
    done
    echo "Sign in from Hermes.app as user 'harsh'; copy the password with:"
    echo "  security find-generic-password -a \"\$USER\" -s $SVC_GATEWAY -w | pbcopy"
    ;;
  vnc)
    # VNC passwords count 8 characters; 8 random alphanumerics. noVNC is reachable only
    # on the Mac's 127.0.0.1 and only from its own page, so this guards the last step.
    if exists "$SVC_VNC" && [ "${2:-}" != "--replace" ]; then
      echo "  $SVC_VNC: present (run again with --replace for a new one)"
    else
      VALUE="$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 8 || true)"
      printf 'add-generic-password -U -a "%s" -s "%s" -l "job-autopilot noVNC password" -w "%s"\n' \
        "$ACCOUNT" "$SVC_VNC" "$VALUE" | security -i >/dev/null
      unset VALUE
      readback "$SVC_VNC"
    fi
    echo "Copy it for noVNC with:"
    echo "  security find-generic-password -a \"\$USER\" -s $SVC_VNC -w | pbcopy"
    ;;
  status)
    for s in "$SVC_LISA" "$SVC_MAILFLARE" "$SVC_VAULT" "$SVC_GUARD" "$SVC_GATEWAY" "$SVC_GATEWAY_SESSION" "$SVC_VNC"; do
      if exists "$s"; then echo "  $s: present"; else echo "  $s: MISSING"; fi
    done
    ;;
  *)
    sed -n '6,16p' "$0" | sed 's/^# //'
    exit 2
    ;;
esac
