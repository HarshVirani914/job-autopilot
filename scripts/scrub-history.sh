#!/usr/bin/env bash
# Remove lines that look like an API key from ~/.zsh_history (and ~/.bash_history).
# Run it AFTER the old LISA key is revoked: scrubbing does not make a leaked key safe.
#
# Usage:  bash scripts/scrub-history.sh            # dry run: counts only
#         bash scripts/scrub-history.sh --apply    # rewrite the files
#
# Nothing matched is printed. zsh keeps history in memory and writes it back on exit,
# so close every other terminal first, and start a new shell afterwards.
set -euo pipefail

# OpenAI-style keys (Open WebUI issues sk-...), plus any line that sets a LISA key.
PATTERN='sk-[A-Za-z0-9_-]{20,}|LISA[A-Z_]*KEY[[:space:]]*=|Authorization:[[:space:]]*Bearer[[:space:]]+[A-Za-z0-9._-]{20,}'
APPLY="${1:-}"

for f in "$HOME/.zsh_history" "$HOME/.bash_history"; do
  [ -f "$f" ] || continue
  n="$(LC_ALL=C grep -c -E "$PATTERN" "$f" || true)"
  echo "$f: $n matching line(s)"
  if [ "$APPLY" = "--apply" ] && [ "$n" -gt 0 ]; then
    tmp="$(mktemp "$f.XXXXXX")"
    LC_ALL=C grep -v -E "$PATTERN" "$f" > "$tmp" || true
    chmod 600 "$tmp"
    mv "$tmp" "$f"
    echo "  removed. Remaining: $(LC_ALL=C grep -c -E "$PATTERN" "$f" || true)"
  fi
done

[ "$APPLY" = "--apply" ] || echo "Dry run. Re-run with --apply to remove them."
