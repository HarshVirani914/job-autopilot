#!/command/with-contenv sh
# shellcheck shell=sh
# s6 cont-init hook (issue #27), installed as /etc/cont-init.d/03-job-autopilot-profile.
# Runs at every container start, after the image's own setup has seeded and chowned
# HERMES_HOME, and writes the Hermes job profile (src/hermes/main.ts) as the hermes user:
# the job-autopilot profile the gateway serves, and an inert default profile. The
# container environment it sees holds secrets; the installer writes only ${NAME}
# references to them. A refused profile (Playwright not behind the browser proxy) stops
# the container from starting.
set -eu
s6-setuidgid hermes node /opt/autopilot/src/hermes/main.ts install --home "${HERMES_HOME:-/opt/data}"
