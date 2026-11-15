#!/bin/sh
# Starts the virtual display, the VNC server behind noVNC, and Playwright MCP, which
# launches Chrome headed on that display with the persistent profile.
set -eu

screen="${SCREEN_SIZE:-1440x900}"
profile=/home/browser/profile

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

# VNC listens on the container's loopback only; noVNC (websockify) is the one way in,
# and compose publishes it on the Mac's 127.0.0.1 only.
x11vnc -display :99 -localhost -rfbport 5900 -forever -shared -nopw -quiet >/dev/null 2>&1 &
websockify --web /usr/share/novnc 6080 localhost:5900 >/dev/null 2>&1 &

# The workspace root is /staging, so the only local files the browser can upload or open
# are the staged ones.
cd /staging
exec mcp-server-playwright \
  --ignore-roots \
  --browser chrome \
  --user-data-dir "$profile" \
  --output-dir /home/browser/output \
  --shared-browser-context \
  --host 0.0.0.0 --port 8931 \
  --allowed-hosts browser:8931,localhost:8931
