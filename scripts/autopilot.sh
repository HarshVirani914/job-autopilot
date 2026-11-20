#!/usr/bin/env bash
# Job Autopilot launcher for the Mac (issue #20). Starts the Docker stack in compose.yaml
# with the secrets from the macOS login Keychain and keeps the Mac awake for the run
# window. The secrets go to `docker compose` as environment variables and from there to
# the containers that need them (LISA, Mailflare and vault to the pipeline container only,
# #52); they are never written to a file, put on a command line or printed. Each `up` also
# generates a fresh pipeline token, the bearer token Hermes calls the pipeline with.
#
# Usage:
#   scripts/autopilot.sh up [--until HH:MM] [--no-fetch]
#       Fetch the newest collected set (starting a Collect run first when the newest
#       is 3 or more hours old) and read the sources it skipped or could not read here
#       on the Mac; when it is missing or more than 12 hours old, read every public
#       board here instead (the containers cannot: the pipeline's egress reaches LISA and
#       Mailflare only). Then build and start the stack, copy the set in, and keep the
#       Mac awake until the end of the run window (07:00 unless --until says otherwise).
#       --no-fetch skips both fetch and collection.
#   scripts/autopilot.sh stop      Stop the run now, as the review UI's Stop button does:
#       every agent tool and browser call is refused until the run is resumed.
#   scripts/autopilot.sh vault     Print the vault's accounts (site, email, password) here,
#       decrypted on the Mac with the Keychain key; the review UI never shows passwords.
#   scripts/autopilot.sh down      Stop the stack (volumes are kept) and let the Mac sleep.
#   scripts/autopilot.sh status    Containers, and whether the Mac is being kept awake.
#   scripts/autopilot.sh check [--reach]
#       Check the egress rules from inside the running pipeline container, and that the
#       agent container has no way out and holds no pipeline secret. With --reach it also
#       calls LISA and Mailflare through the proxy with the real keys and prints only the
#       HTTP status.
#   scripts/autopilot.sh acceptance [--live]
#       The acceptance run (docs/acceptance.md): a stack of its own (project
#       job-autopilot-acceptance, compose.acceptance.yaml) with the mock application site
#       and a fake Mailflare, fresh volumes, and scratch copies of Resumes applications/ and
#       library/provisional.yml under runs/acceptance. Starts the run through Hermes on real
#       LISA (dry unless --live; live submits to the mock site only), waits for it, then runs
#       acceptance-check. Gateway, noVNC and review on 9129, 6081 and 6091.
#   scripts/autopilot.sh acceptance-check
#       Prints pass or fail per acceptance criterion from the mock site's records and the
#       pipeline state of the running acceptance stack; exits 1 when one fails.
#   scripts/autopilot.sh acceptance-down   Stop the acceptance stack and delete its volumes.
#
# Settings: AUTOPILOT_RESUMES_DIR (default: the Resumes repository next to this one),
# AUTOPILOT_APPLY_SKILL (the Resumes apply skill's folder, default .claude/skills/apply in it),
# GATEWAY_PORT (9119), NOVNC_PORT (6080) and REVIEW_PORT (6090) on the Mac's 127.0.0.1.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"
runs="$root/runs"
resumes="${AUTOPILOT_RESUMES_DIR:-$root/../Resumes}"
[ -d "$resumes" ] && resumes="$(cd "$resumes" && pwd -P)"
export AUTOPILOT_RESUMES_DIR="$resumes"

die() { echo "autopilot: $*" >&2; exit 1; }

# From the repository root: Docker reads the seccomp profile path in compose.yaml from there.
compose() { (cd "$root" && docker compose --project-directory "$root" -f "$root/compose.yaml" "$@"); }

usage() { sed -n '7,40p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# The acceptance stack (#73): its own project, so none of the real stack's volumes is touched.
ACCEPTANCE_PROJECT=job-autopilot-acceptance
acceptance_compose() {
  (cd "$root" && docker compose --project-directory "$root" -p "$ACCEPTANCE_PROJECT" \
    -f "$root/compose.yaml" -f "$root/compose.acceptance.yaml" "$@")
}

# Keychain service → environment variable, for every secret the stack needs.
SECRETS=(
  "job-autopilot.lisa:AUTOPILOT_LISA_KEY"
  "job-autopilot.mailflare:MAILFLARE_MCP_KEY"
  "job-autopilot.vault:AUTOPILOT_VAULT_KEY"
  "job-autopilot.gateway:HERMES_DASHBOARD_BASIC_AUTH_PASSWORD"
  "job-autopilot.gateway-session:HERMES_DASHBOARD_BASIC_AUTH_SECRET"
  "job-autopilot.vnc:VNC_PASSWORD"
)

# Arguments: Keychain services not to read (the acceptance stack has no use for Mailflare's).
read_secrets() {
  local entry service var value missing=() skip=" $* "
  for entry in "${SECRETS[@]}"; do
    service="${entry%%:*}"; var="${entry#*:}"
    case "$skip" in *" $service "*) continue ;; esac
    if value="$(security find-generic-password -a "$USER" -s "$service" -w 2>/dev/null)" && [ -n "$value" ]; then
      printf -v "$var" '%s' "$value"
      export "${var?}"
    else
      missing+=("$service")
    fi
  done
  unset value
  # Not a Keychain secret: a fresh random token for every `up`, so nothing real is reused.
  AUTOPILOT_PIPELINE_TOKEN="$(od -An -tx1 -N32 /dev/urandom | tr -d ' \n')"
  [ "${#AUTOPILOT_PIPELINE_TOKEN}" -eq 64 ] || die "could not generate the pipeline token"
  export AUTOPILOT_PIPELINE_TOKEN
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "autopilot: missing from the login Keychain: ${missing[*]}" >&2
    echo "  Store them with scripts/keychain-setup.sh (lisa, mailflare, vault, gateway, vnc)." >&2
    exit 1
  fi
}

# Everything the pipeline and agent containers bind-mount must exist first: Docker would otherwise
# create a missing source as an empty root-owned directory, even in place of a file.
check_mounts() {
  [ -d "$resumes" ] || die "Resumes repository not found at $resumes (set AUTOPILOT_RESUMES_DIR)"
  local dir
  for dir in profile stories library config cv applications; do
    [ -d "$resumes/$dir" ] || die "missing $resumes/$dir"
  done
  [ -f "$resumes/library/provisional.yml" ] || die "missing $resumes/library/provisional.yml (it must be a file)"
  # The Resumes apply skill, linked into the Hermes job profile read-only (#27).
  local skill="${AUTOPILOT_APPLY_SKILL:-$resumes/.claude/skills/apply}"
  [ -f "$skill/SKILL.md" ] || die "no apply skill at $skill (set AUTOPILOT_APPLY_SKILL to the folder holding its SKILL.md)"
  [ -d "$root/documents" ] || { mkdir -p "$root/documents"; echo "Created an empty documents/ folder; put the curated upload copies there."; }
}

# The Chromium the cv build uses must match the playwright package in Resumes/cv.
cv_playwright_version() {
  local pkg="$resumes/cv/node_modules/playwright/package.json"
  [ -f "$pkg" ] || return 0
  sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg" | head -n 1
}

# Seconds from now until HH:MM, today or tomorrow. AUTOPILOT_CLOCK (HH:MM:SS) fixes
# "now" for tests.
seconds_until() {
  local now h m s uh um now_s end_s d
  now="${AUTOPILOT_CLOCK:-$(date +%H:%M:%S)}"
  IFS=: read -r h m s <<<"$now"
  IFS=: read -r uh um <<<"$1"
  now_s=$((10#$h * 3600 + 10#$m * 60 + 10#${s:-0}))
  end_s=$((10#$uh * 3600 + 10#$um * 60))
  d=$(( (end_s - now_s + 86400) % 86400 ))
  [ "$d" -eq 0 ] && d=86400
  echo "$d"
}

caffeinate_pid() {
  local pid
  [ -f "$runs/caffeinate.pid" ] || return 1
  pid="$(cat "$runs/caffeinate.pid")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && [ "$(ps -o comm= -p "$pid" 2>/dev/null | sed 's#.*/##')" = caffeinate ] && echo "$pid"
}

let_sleep() {
  local pid
  if pid="$(caffeinate_pid)"; then kill "$pid" 2>/dev/null || true; fi
  rm -f "$runs/caffeinate.pid"
}

# -i: no idle sleep, -m: no disk sleep, -s: no system sleep while on AC power.
keep_awake() {
  local secs
  secs="$(seconds_until "$1")"
  let_sleep
  mkdir -p "$runs"
  nohup caffeinate -i -m -s -t "$secs" >/dev/null 2>&1 &
  echo "$!" >"$runs/caffeinate.pid"
  echo "Keeping the Mac awake until $1 ($((secs / 60)) minutes; plug it in, -s only holds on AC power)."
}

# The set GitHub Actions collected, or, when there is none fresh, one collected here with
# the same public-source adapters (no secrets, no logins). On the Mac this needs Node 26.
# A fresh set is completed here: the sources it skipped (Workday, whose hosts block
# GitHub's runners) or could not read are read from this Mac. The set the Mac had
# before is kept as previous.json.gz, for first-seen times and reusable details.
refresh_collection() {
  local set="$runs/collected/collected.json.gz" prev="$runs/collected/previous.json.gz"
  mkdir -p "$runs/collected"
  if [ -f "$set" ]; then cp "$set" "$prev"; fi
  "$root/scripts/fetch-collection.sh" || echo "Could not fetch the collected set." >&2
  if (cd "$root" && node src/collect/main.ts fresh "$set"); then
    echo "Reading the sources the collection skipped or could not read on this Mac…"
    (cd "$root" && node src/collect/main.ts complete "$set" --previous "$prev") \
      || echo "Completing the set failed; tonight's discovery lacks the sources it could not read." >&2
    return 0
  fi
  echo "Reading the public boards on this Mac (the container cannot reach them)…"
  local from="$set"
  [ -f "$prev" ] && from="$prev"
  if (cd "$root" && node src/collect/main.ts collect --out "$set.new" --previous "$from"); then
    mv "$set.new" "$set"
  else
    rm -f "$set.new"
    echo "The local collection failed; tonight's discovery has no fresh postings from the boards." >&2
  fi
}

# #52 moved the agent network to a fixed subnet, and `docker compose up` refuses a network
# whose config differs from compose.yaml. An older stack left one with another subnet: remove
# it when no container is attached, otherwise tell Harsh to take the old stack down first.
fix_stale_agent_network() {
  local want net have
  want="$(compose config 2>/dev/null | awk '/subnet:/ { print $NF; exit }')" || true
  [ -n "$want" ] || return 0
  net="$(docker network ls --filter label=com.docker.compose.project=job-autopilot \
    --filter label=com.docker.compose.network=agent --format '{{.Name}}' | head -n 1)" || true
  [ -n "$net" ] || return 0
  # Prints the attached container count, then the subnets.
  have="$(docker network inspect "$net" --format '{{len .Containers}} {{range .IPAM.Config}}{{.Subnet}} {{end}}')" || return 0
  case " ${have#* } " in *" $want "*) return 0 ;; esac
  if [ "${have%% *}" != 0 ]; then
    die "network $net has subnet ${have#* } but compose.yaml wants $want, and containers are still attached. Run scripts/autopilot.sh down first, then up again."
  fi
  echo "Removing the stale network $net (subnet ${have#* }; compose.yaml wants $want)."
  docker network rm "$net" >/dev/null || die "could not remove the stale network $net"
}

cmd_up() {
  local until="07:00" fetch=1 version
  while [ $# -gt 0 ]; do
    case "$1" in
      --until) until="${2:?--until needs HH:MM}"; shift 2 ;;
      --no-fetch) fetch=0; shift ;;
      *) usage ;;
    esac
  done
  [[ "$until" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || die "--until wants HH:MM, got $until"
  command -v docker >/dev/null || die "docker not found"
  command -v security >/dev/null || die "security not found (the launcher reads the macOS Keychain)"
  command -v caffeinate >/dev/null || die "caffeinate not found"

  check_mounts
  read_secrets
  version="$(cv_playwright_version)"
  [ -n "$version" ] && export CV_PLAYWRIGHT_VERSION="$version"

  if [ "$fetch" = 1 ]; then refresh_collection; fi

  fix_stale_agent_network
  compose up --detach --build --wait
  # The secrets are in the containers now; drop them from this shell.
  local entry
  for entry in "${SECRETS[@]}"; do unset "${entry#*:}"; done
  unset AUTOPILOT_PIPELINE_TOKEN

  if [ -f "$runs/collected/collected.json.gz" ]; then
    compose cp "$runs/collected/collected.json.gz" pipeline:/data/state/collected/collected.json.gz
    echo "Copied the collected set into the state volume."
  fi

  keep_awake "$until"
  cat <<EOF
Stack is up.
  Gateway for Hermes.app (Settings → Gateways → Remote gateway): http://127.0.0.1:${GATEWAY_PORT:-9119}
    user: harsh, password: security find-generic-password -a "\$USER" -s job-autopilot.gateway -w | pbcopy
  Review (needs-you queue, Stop): http://127.0.0.1:${REVIEW_PORT:-6090}/
  Browser (noVNC): http://127.0.0.1:${NOVNC_PORT:-6080}/vnc.html
    password: security find-generic-password -a "\$USER" -s job-autopilot.vnc -w | pbcopy
EOF
}

# Halts the run inside the pipeline container; the stack keeps running so it can be resumed.
cmd_stop() {
  compose exec -T pipeline node /opt/autopilot/src/review/stop.ts
}

# The vault is decrypted here on the Mac, with the key from the Keychain; the encrypted
# file comes out of the running pipeline container. The key goes to age through a file
# descriptor, never argv; the entries go to this terminal only.
cmd_vault() {
  command -v age >/dev/null 2>&1 || die "age is not installed (brew install age)."
  local key
  key="$(security find-generic-password -a "$USER" -s job-autopilot.vault -w 2>/dev/null)" ||
    die "no vault key in the Keychain (scripts/keychain-setup.sh vault)."
  compose exec -T pipeline cat /data/vault/vault.age | age -d -i <(printf '%s\n' "$key")
}

cmd_down() {
  compose down
  let_sleep
  echo "Stack stopped; volumes kept. The Mac may sleep again."
}

cmd_status() {
  compose ps
  local pid
  if pid="$(caffeinate_pid)"; then echo "Mac kept awake (caffeinate pid $pid)."; else echo "Mac not kept awake."; fi
}

# Runs inside the pipeline container, then the agent container. Each check prints ok/FAIL;
# the exit code counts FAILs.
cmd_check() {
  local reach=0 fails=0
  [ "${1:-}" = "--reach" ] && reach=1
  echo "pipeline container:"
  compose exec -T -e REACH="$reach" pipeline sh -s <<'EOF' || fails=$((fails + $?))
fails=0
ok() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1"; fails=$((fails + 1)); }
code() { curl -s -o /dev/null -m 15 -w '%{http_code}' "$@" 2>/dev/null; }
# Without curl every probe below fails, which would read as "refused": stop instead.
command -v curl >/dev/null 2>&1 || { bad "curl is missing from the pipeline image"; exit "$fails"; }

if curl -s -o /dev/null -m 5 --noproxy '*' https://example.com 2>/dev/null; then
  bad "direct connection to example.com succeeded"
else ok "no direct route out"; fi

if getent hosts example.com >/dev/null 2>&1; then
  bad "external DNS resolves inside the agent network"
else ok "external DNS does not resolve"; fi

c="$(code https://example.com)"
if [ "$c" = 000 ] || [ "$c" = 403 ]; then ok "proxy refuses example.com"; else bad "proxy let example.com through ($c)"; fi

c="$(code http://chat-1.ki-awz.iisys.de/)"
if [ "$c" = 403 ]; then ok "proxy refuses plain HTTP"; else bad "plain HTTP through the proxy answered $c"; fi

if [ "$REACH" = 1 ]; then
  c="$(code -H "Authorization: Bearer $AUTOPILOT_LISA_KEY" https://chat-1.ki-awz.iisys.de/api/v1/models)"
  if [ "$c" = 200 ]; then ok "LISA answers through the proxy (200)"; else bad "LISA through the proxy answered $c"; fi
  c="$(code -X POST -H "Authorization: Bearer $MAILFLARE_MCP_KEY" -H 'content-type: application/json' \
    -H 'accept: application/json, text/event-stream' \
    --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"autopilot-check","version":"0"}}}' \
    "$MAILFLARE_MCP_URL")"
  if [ "$c" = 200 ]; then ok "Mailflare answers through the proxy (200)"; else bad "Mailflare through the proxy answered $c"; fi
fi
exit "$fails"
EOF
  echo "agent container:"
  compose exec -T agent sh -s <<'EOF' || fails=$((fails + $?))
fails=0
ok() { echo "  ok    $1"; }
bad() { echo "  FAIL  $1"; fails=$((fails + 1)); }

for name in AUTOPILOT_LISA_KEY MAILFLARE_MCP_KEY AUTOPILOT_VAULT_KEY; do
  if env | grep -q "^$name="; then bad "holds $name"; else ok "no $name"; fi
done
for host in egress browser example.com; do
  if getent hosts "$host" >/dev/null 2>&1; then bad "$host resolves"; else ok "$host does not resolve"; fi
done
c="$(curl -s -o /dev/null -m 5 -w '%{http_code}' -X POST http://pipeline:8930/mcp 2>/dev/null)"
if [ "$c" = 401 ]; then ok "pipeline refuses a call without the token (401)"; else bad "pipeline without the token answered $c"; fi
exit "$fails"
EOF
  return "$fails"
}

# Scratch copies of what tailoring and the tracker write, so the real Resumes
# applications/ folder and library/provisional.yml are never touched (#73).
acceptance_scratch() {
  local scratch="$1"
  rm -rf "$scratch/applications" "$scratch/library"
  mkdir -p "$scratch/applications" "$scratch/library"
  if [ -f "$resumes/applications/tracker.yml" ]; then cp "$resumes/applications/tracker.yml" "$scratch/applications/tracker.yml"
  else printf '[]\n' >"$scratch/applications/tracker.yml"; fi
  if [ -f "$resumes/applications/TRACKER.md" ]; then cp "$resumes/applications/TRACKER.md" "$scratch/applications/TRACKER.md"; fi
  # The review container mounts tracker.md (the same file on the Mac's case-insensitive disk).
  touch "$scratch/applications/tracker.md"
  cp "$resumes/library/provisional.yml" "$scratch/library/provisional.yml"
  # Harsh's answers plus answers for the mock site's questions. One of its questions
  # ("Warum möchtest du ausgerechnet bei Nordlicht arbeiten?") stays unanswered on
  # purpose: it exercises the unknown-question flag. Workday 2002's endless questions are
  # answered for every page up to its step cap (15), so it hits the cap, not a question.
  if [ -f "$root/answers.yml" ]; then cp "$root/answers.yml" "$scratch/answers.yml"; else printf 'answers:\n' >"$scratch/answers.yml"; fi
  cat >>"$scratch/answers.yml" <<'ANSWERS'
  # Acceptance only: answers for the mock application site, never Harsh's.
  - id: acc-work-authorization
    questions: ["Are you legally authorized to work in Germany?"]
    answer: "Yes"
  - id: acc-notice-period
    questions: ["What is your notice period or earliest start date?"]
    answer: "Immediately"
  - id: acc-salary
    questions: ["What are your salary expectations (EUR per year)?", "What is your expected hourly rate (EUR)?"]
    answer: "Negotiable"
  - id: acc-how-heard
    questions: ["How did you hear about this job?", "Wie sind Sie auf uns aufmerksam geworden? / How did you find us?"]
    answer: "Job board"
  - id: acc-relocate
    questions: ["Are you willing to relocate to Munich?"]
    answer: "Yes"
  - id: acc-hours
    questions: ["Wie viele Stunden pro Woche können Sie arbeiten? / Hours per week"]
    answer: "20"
  - id: acc-langchain
    questions: ["How many years of work experience do you have with LangChain?"]
    answer: "1"
  - id: acc-start-date
    questions: ["Frühester Eintrittstermin / Earliest start date"]
    answer: "Immediately"
  - id: acc-salary-de
    questions: ["Gehaltsvorstellung / Salary expectations"]
    answer: "Negotiable"
  - id: acc-ros2
    questions: ["Wie viele Jahre Erfahrung haben Sie mit ROS 2? / Years of ROS 2 experience"]
    answer: "1"
  - id: acc-robot-words
    questions: ["Describe your favourite robot in exactly three words."]
    answer: "Curious, precise, tireless"
  - id: acc-motivation
    questions:
ANSWERS
  for n in $(seq 1 15); do
    printf '      - "Additional question %s: please tell us more about your motivation (%s)."\n' "$n" "$n" >>"$scratch/answers.yml"
  done
  printf '    answer: "I want to build AI systems that ship."\n' >>"$scratch/answers.yml"
}

cmd_acceptance() {
  local live=0 scratch="$runs/acceptance" message log version entry waited
  while [ $# -gt 0 ]; do
    case "$1" in
      --live) live=1; shift ;;
      *) usage ;;
    esac
  done
  command -v docker >/dev/null || die "docker not found"
  command -v security >/dev/null || die "security not found (the launcher reads the macOS Keychain)"

  check_mounts
  read_secrets job-autopilot.mailflare
  version="$(cv_playwright_version)"
  [ -n "$version" ] && export CV_PLAYWRIGHT_VERSION="$version"

  # A fresh acceptance stack every time: its own volumes only (project $ACCEPTANCE_PROJECT).
  # The scratch directory is exported first: compose refuses to read compose.acceptance.yaml
  # without it, and a failed down would silently keep the last run's volumes (and its run).
  export AUTOPILOT_ACCEPTANCE_DIR="$scratch"
  acceptance_compose down --volumes --remove-orphans >/dev/null 2>&1 \
    || [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$ACCEPTANCE_PROJECT")" ] \
    || die "could not remove the previous acceptance stack's volumes"
  acceptance_scratch "$scratch"
  export GATEWAY_PORT="${ACCEPTANCE_GATEWAY_PORT:-9129}" NOVNC_PORT="${ACCEPTANCE_NOVNC_PORT:-6081}" REVIEW_PORT="${ACCEPTANCE_REVIEW_PORT:-6091}"
  acceptance_compose up --detach --build --wait
  # The secrets are in the containers now; drop them from this shell.
  for entry in "${SECRETS[@]}"; do unset "${entry#*:}"; done
  unset AUTOPILOT_PIPELINE_TOKEN

  cat <<EOF
Acceptance stack is up (project $ACCEPTANCE_PROJECT; the real stack's volumes are untouched).
  Browser (noVNC): http://127.0.0.1:$NOVNC_PORT/vnc.html   Review: http://127.0.0.1:$REVIEW_PORT/
  Scratch Resumes applications/ and provisional.yml: $scratch
EOF
  if [ "$live" = 1 ]; then
    message="Start a live run now. This is the acceptance run: every posting is on the mock application site, so submit for real."
  else
    message="Start a dry run now. This is the acceptance run against the mock application site."
  fi
  # Keeps the Mac awake while Hermes works, until this script exits.
  if command -v caffeinate >/dev/null; then (caffeinate -i -m -s -w $$ >/dev/null 2>&1 &); fi
  # The agent container is healthy before its profile installer (03-job-autopilot-profile)
  # has finished; wait up to ~60 s for the profile's config and .env.
  waited=0
  until acceptance_compose exec -T agent test -f /opt/data/profiles/job-autopilot/config.yaml -a -f /opt/data/profiles/job-autopilot/.env >/dev/null 2>&1; do
    [ "$waited" -ge "${PROFILE_WAIT_SECONDS:-60}" ] && die "the Hermes profile job-autopilot was not installed within ${PROFILE_WAIT_SECONDS:-60} s"
    sleep 2
    waited=$((waited + 2))
  done
  log="$scratch/hermes-$(date +%Y%m%d-%H%M%S).log"
  echo "Starting the $([ "$live" = 1 ] && echo live || echo dry) run through Hermes; its answer goes to $log."
  acceptance_compose exec -T -u hermes -e HOME=/opt/data agent \
    hermes -p job-autopilot chat -Q -s job-autopilot-run -q "$message" 2>&1 | tee "$log" || true
  cmd_acceptance_check
}

# Runs in the acceptance stack's review container, which reaches the mock site and holds
# the state volume.
cmd_acceptance_check() {
  acceptance_compose exec -T review node /opt/autopilot/src/acceptance/check-main.ts
}

cmd_acceptance_down() {
  export AUTOPILOT_ACCEPTANCE_DIR="$runs/acceptance"
  acceptance_compose down --volumes --remove-orphans
  echo "Acceptance stack stopped and its volumes deleted; the real stack is untouched."
}

case "${1:-}" in
  up) shift; cmd_up "$@" ;;
  stop) cmd_stop ;;
  vault) cmd_vault ;;
  down) cmd_down ;;
  status) cmd_status ;;
  check) shift; cmd_check "$@" ;;
  acceptance) shift; cmd_acceptance "$@" ;;
  acceptance-check) cmd_acceptance_check ;;
  acceptance-down) cmd_acceptance_down ;;
  *) usage ;;
esac
