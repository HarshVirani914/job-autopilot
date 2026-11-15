#!/bin/sh
# Starts the virtual display, the VNC server behind noVNC, and Playwright MCP, which
# launches Chrome headed on that display with the persistent profile.
set -eu

screen="${SCREEN_SIZE:-1440x900}"
profile=/home/browser/profile

# noVNC drives a browser that holds logged-in sessions, so it needs a password (from the
# launcher, out of the Keychain) and accepts WebSocket upgrades only from its own page.
[ -n "${VNC_PASSWORD:-}" ] || { echo "VNC_PASSWORD is not set; refusing to start VNC without one" >&2; exit 1; }
[ -n "${NOVNC_ORIGINS:-}" ] || { echo "NOVNC_ORIGINS is not set" >&2; exit 1; }

# Chrome locks the profile to a host name; a container that stopped without closing
# Chrome leaves the lock behind and the next start would refuse the profile.
rm -f "$profile/SingletonLock" "$profile/SingletonSocket" "$profile/SingletonCookie"

Xvfb :99 -screen 0 "${screen}x24" -nolisten tcp &
i=0
until [ -e /tmp/.X11-unix/X99 ]; do
  i=$((i + 1)); [ "$i" -gt 50 ] && { echo "Xvfb did not start" >&2; exit 1; }
  sleep 0.1
done
fluxbox >/dev/null 2>&1 &

# The password goes to x11vnc through a private file it reads and deletes (rm:), never
# through a command line; then it leaves this shell's environment before Chrome starts.
pwfile="$(mktemp)"
chmod 600 "$pwfile"
printf '%s\n' "$VNC_PASSWORD" >"$pwfile"
unset VNC_PASSWORD

# VNC listens on the container's loopback only; noVNC (websockify) is the one way in,
# and compose publishes it on the Mac's 127.0.0.1 only. ExpectOrigin refuses a WebSocket
# opened by any other page, so a website in Harsh's own browser cannot connect.
x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -passwdfile "rm:$pwfile" -quiet >/dev/null 2>&1 &
websockify --web /usr/share/novnc \
  --auth-plugin websockify.auth_plugins.ExpectOrigin --auth-source "$NOVNC_ORIGINS" \
  6080 localhost:5900 >/dev/null 2>&1 &

# Chrome's own sandbox needs user and PID namespaces, which Docker's default seccomp
# profile refuses ("Failed to move to new namespace"), so Chrome runs with --no-sandbox
# and the container is the boundary: it holds no host files and no secrets but the VNC
# password. Site isolation between pages stays on.
# The workspace root is /staging, so the only local files the browser can upload or open
# are the staged ones.
cd /staging
exec playwright-mcp \
  --ignore-roots \
  --browser chrome \
  --no-sandbox \
  --user-data-dir "$profile" \
  --output-dir /home/browser/output \
  --shared-browser-context \
  --host 0.0.0.0 --port 8931 \
  --allowed-hosts browser:8931,localhost:8931
