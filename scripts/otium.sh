#!/usr/bin/env bash
# Otium launcher for the Mac. Everything runs as plain processes on the Mac, no
# Docker, all listening on 127.0.0.1 only:
#
#   pipeline  node src/pipeline/main.ts: the pipeline MCP server (:8930/mcp, bearer token),
#             its model proxy (:4100) and its redacting browser proxy (:8932). The only
#             process that gets the model, Mailflare and vault secrets from the Keychain.
#   browser   Playwright MCP (:8931) driving the Mac's Google Chrome with a profile of its
#             own (runs/browser-profile): a normal Chrome window you can watch and take over.
#   review    node src/review/main.ts: the review UI (:6090), the needs-you queue and Stop.
#   Hermes    the Mac's own Hermes Agent. `up` writes its otium profile into
#             ~/.hermes/profiles/otium (and nothing else there); Hermes reaches the
#             pipeline with the token and Playwright only through the browser proxy.
#
# Usage:
#   scripts/otium.sh up [--until HH:MM] [--no-fetch]
#       Fetch the newest collected set (starting a Collect run first when the newest is 3
#       or more hours old) and read the sources it skipped or could not read here; when it
#       is missing or more than 12 hours old, read every public board here instead.
#       --no-fetch skips both. Then start the pipeline, the browser and the review UI,
#       write the Hermes profile. The Mac is kept awake for as long as a run runs, at any
#       hour; --until HH:MM keeps it awake until then as well.
#   scripts/otium.sh run live|dry [--core]
#       Start tonight's run through Hermes in the background (after `up`); its output goes
#       to runs/services/hermes.log. Or start it from Hermes.app in the otium profile.
#       --core starts it on the new core instead, in a profile of its own (otium-core).
#   scripts/otium.sh nightly live|dry
#       `up` when the stack is not running, then `run`: what the daily schedule starts.
#   scripts/otium.sh schedule HH:MM live|dry [daily|mon,wed,fri|weekdays|weekends] | off | status
#       Start a run by itself at HH:MM, every day or on the weekdays you name (a launchd job, dev.otium.nightly,
#       running `nightly`). The Mac must be awake then; a run missed while it slept starts
#       when it wakes. off removes the job; status prints it.
#   scripts/otium.sh stop      Stop the run now, as the review UI's Stop button does:
#       every agent tool and browser call is refused until the run is resumed.
#   scripts/otium.sh vault     Print the vault's accounts (site, email, password),
#       decrypted with the Keychain key; the review UI never shows passwords.
#   scripts/otium.sh vault set-default [--email E] | set SITE [--email E] | list
#       Your fixed password for every new portal account, or one site's own password (an
#       account you made by hand), typed without echo; list names sites, never passwords.
#   scripts/otium.sh down      Stop every process (state is kept) and let the Mac sleep.
#   scripts/otium.sh status    Which processes run, and whether the Mac is kept awake.
#   scripts/otium.sh on-demand install|uninstall|status
#       On-demand start: launchd holds the ports (8930, 8932, 4100, 6090) and the
#       first connection to one, a Hermes.app chat in the otium profile or the
#       review UI, starts the stack (`up --on-demand`); it stops itself after
#       AUTOPILOT_IDLE_DOWN_MINUTES (default 60) with no request, no run running and no
#       Hermes. Nothing of ours runs while it is down. The services then listen 10000
#       ports higher, behind launchd. `down` stops them until the next connection;
#       uninstall removes the launchd jobs.
#   scripts/otium.sh acceptance [--live] [--yes] [--agent hermes|claude|codex|antigravity|opencode] [--model M] [--effort E]
#       The acceptance run (docs/acceptance.md): processes of their own on other ports, the
#       mock application site and a fake Mailflare, fresh state and a scratch copy of the
#       user data directory under runs/acceptance. Starts the run through Hermes on the real model endpoint
#       (dry unless --live; live submits to the mock site only), waits for it, then runs
#       acceptance-check; it states the time and cost first and asks to continue on a terminal
#       (--yes skips the question); a live run then goes on with the user's morning (acceptance-morning)
#       and checks again. Review on 6091. --agent starts the run in that agent instead of Hermes,
#       with the dashboard's own launch code (src/acceptance/launch.ts); Antigravity and OpenCode
#       are started by you in the agent itself (the launcher waits and then checks). --model and
#       --effort apply to Claude Code and Codex; the same choice runs the morning's apply-only run.
#   scripts/otium.sh acceptance verify <result.json>
#       Maintainers: adds a passed full live run's result (runs/acceptance-results/) to verified.json.
#   scripts/otium.sh acceptance-check [--stage morning]
#       Prints pass or fail per acceptance criterion from the mock site's records and the
#       acceptance state; exits 1 when one fails.
#   scripts/otium.sh acceptance-morning
#       The user's morning through the review UI's API: reads the review, solves the fake
#       CAPTCHA, answers the one unknown question, hands both jobs back, and waits until the
#       same agent (started by the review UI) has finished them.
#   scripts/otium.sh migrate           Carry Keychain secrets, launchd jobs and the Hermes profile over from
#                                      the earlier name (job-autopilot).
#   scripts/otium.sh acceptance-down   Stop the acceptance processes.
#
# Settings: see docs/reference.md. Any of them can also be set in autopilot.env (below).
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd -P)"

# autopilot.env in this repository (gitignored; see examples/autopilot.env): KEY=VALUE
# lines for settings such as AUTOPILOT_DATA and MAILFLARE_MCP_URL, so a start by launchd
# (on-demand) gets them too. A variable already set in the environment wins.
if [ -f "$root/autopilot.env" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in '' | '#'*) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    if ! [[ "$line" == *=* && "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]]; then
      echo "autopilot: autopilot.env: not a KEY=VALUE line: $key" >&2
      exit 1
    fi
    case "$value" in "~/"*) value="$HOME/${value#"~/"}" ;; esac
    [ -z "${!key:-}" ] && export "$key=$value"
  done <"$root/autopilot.env"
fi

runs="$root/runs"
services="$runs/services"
data="${AUTOPILOT_DATA:-${AUTOPILOT_RESUMES_DIR:-$root/user}}"
[ -d "$data" ] && data="$(cd "$data" && pwd -P)"
# Settings Otium keeps itself (the dashboard and `otium settings` change them): those that are
# environment variables, for any not set above. The first start imports autopilot.env and the YAML
# files into them. Only AUTOPILOT_DATA and the other paths stay in autopilot.env: the store is found through them.
if [ -d "$data" ] && command -v node >/dev/null 2>&1; then
  while IFS= read -r line || [ -n "$line" ]; do
    key="${line%%=*}"
    value="${line#*=}"
    [[ "$line" == *=* && "$key" =~ ^[A-Z_][A-Z0-9_]*$ ]] || continue
    [ -z "${!key:-}" ] && export "$key=$value"
  done < <(cd "$root" && AUTOPILOT_DATA="$data" node src/cli/main.ts settings env 2>/dev/null || true)
fi
hermes_home="${HERMES_HOME:-$HOME/.hermes}"
playwright_mcp="$root/node_modules/@playwright/mcp/cli.js"

# The model endpoint and models: no built-in default, the user chooses them (otium init model).
# The older AUTOPILOT_LISA_* names still work.
MODEL_API="${AUTOPILOT_MODEL_API:-${AUTOPILOT_LISA_API:-}}"
MODEL_MODELS="${AUTOPILOT_MODEL_MODELS:-${AUTOPILOT_LISA_MODELS:-}}"
MODEL_VISION_MODELS="${AUTOPILOT_MODEL_VISION_MODELS:-${AUTOPILOT_LISA_VISION_MODELS:-}}"
# The Mailflare MCP server that reads the account mailbox, when the mailbox is not IMAP.
MAILFLARE_URL="${MAILFLARE_MCP_URL:-}"

# Which mailbox the pipeline reads (src/accounts/mail.ts): AUTOPILOT_MAIL, else IMAP when
# its host is set, else Mailflare when its URL is set, else none (no portal accounts).
mail_provider() {
  case "${AUTOPILOT_MAIL:-}" in
    imap | mailflare | none) echo "$AUTOPILOT_MAIL" ;;
    "")
      if [ -n "${AUTOPILOT_IMAP_HOST:-}" ]; then echo imap
      elif [ -n "$MAILFLARE_URL" ]; then echo mailflare
      else echo none; fi ;;
    *) die "AUTOPILOT_MAIL must be imap, mailflare or none, not $AUTOPILOT_MAIL" ;;
  esac
}

die() { echo "autopilot: $*" >&2; exit 1; }

usage() { sed -n '15,72p' "$0" | sed 's/^# \{0,1\}//'; exit 2; }

# Keychain service → shell variable. They are never exported here: only the pipeline
# process gets them (start_pipeline exports them in its own subshell).
SECRETS=(
  "otium.model:AUTOPILOT_MODEL_KEY"
  "otium.mailflare:MAILFLARE_MCP_KEY"
  "otium.imap:AUTOPILOT_IMAP_PASSWORD"
  "otium.vault:AUTOPILOT_VAULT_KEY"
)

# Arguments: Keychain services not to read (the acceptance run has no use for the mailbox's).
# Of the two mail secrets only the configured mailbox's is read.
read_secrets() {
  local entry service var value missing=() skip=" $* " provider
  provider="$(mail_provider)" || exit 1
  case "$provider" in
    imap) skip+="otium.mailflare " ;;
    mailflare) skip+="otium.imap " ;;
    none) skip+="otium.mailflare otium.imap " ;;
  esac
  for entry in "${SECRETS[@]}"; do
    service="${entry%%:*}"; var="${entry#*:}"
    case "$skip" in *" $service "*) continue ;; esac
    value="$(security find-generic-password -a "$USER" -s "$service" -w 2>/dev/null)" || value=""
    # The model key was stored as otium.lisa before the rename.
    if [ -z "$value" ] && [ "$service" = otium.model ]; then
      value="$(security find-generic-password -a "$USER" -s otium.lisa -w 2>/dev/null)" || value=""
    fi
    if [ -n "$value" ]; then
      printf -v "$var" '%s' "$value"
    else
      missing+=("$service")
    fi
  done
  unset value
  if [ -n "$prefix" ]; then
    # The acceptance stack listens on 127.0.0.1 only and holds no real data, so its
    # token is a constant. Hermes keeps one gateway daemon per home that outlives a run and
    # keeps the token of the pipeline it first met: a fresh token per run left the next run's
    # agent refused ("a valid token is required").
    AUTOPILOT_PIPELINE_TOKEN="$ACCEPTANCE_TOKEN"
  else
    # The live stack's one token is in the Keychain, made once and kept: Hermes keeps one gateway
    # daemon that outlives the stack and holds the token it first read, so a fresh token per start
    # left every call refused ("a valid bearer token is required") until Hermes restarted.
    # `otium secrets ensure` makes it, or moves an older runs/services/pipeline.token in.
    (cd "$root" && node src/cli/main.ts secrets ensure) >&2 || die "could not make the pipeline token in the Keychain"
    AUTOPILOT_PIPELINE_TOKEN="$(security find-generic-password -a "$USER" -s otium.pipeline-token -w 2>/dev/null)" || AUTOPILOT_PIPELINE_TOKEN=""
  fi
  [ "${#AUTOPILOT_PIPELINE_TOKEN}" -eq 64 ] || die "could not generate the pipeline token"
  if [ "${#missing[@]}" -gt 0 ]; then
    echo "autopilot: missing from the login Keychain: ${missing[*]}" >&2
    echo "  Store them with scripts/keychain-setup.sh (model, vault, and imap or mailflare)." >&2
    exit 1
  fi
}

forget_secrets() {
  local entry
  for entry in "${SECRETS[@]}"; do unset "${entry#*:}"; done
  unset AUTOPILOT_PIPELINE_TOKEN
}

need() { command -v "$1" >/dev/null || die "$1 not found${2:+ ($2)}"; }

check_tools() {
  need node "Node 26: nvm install"
  local major
  major="$(node -p 'process.versions.node.split(".")[0]')"
  [ "$major" -ge 26 ] || die "Node $major found; the pipeline needs Node 26 (nvm use)"
  need security "the launcher reads the macOS Keychain"
  need caffeinate
  need curl
  need hermes "install Hermes Agent"
  [ -d "/Applications/Google Chrome.app" ] || [ -d "$HOME/Applications/Google Chrome.app" ] \
    || die "Google Chrome not found; Playwright MCP drives the installed Chrome"
  [ -f "$playwright_mcp" ] || die "Playwright MCP is not installed: npm ci"
  command -v terminal-notifier >/dev/null \
    || echo "Notifications open nothing when clicked without terminal-notifier: brew install terminal-notifier" >&2
}

# What tailoring reads and writes in the user data directory.
check_data() {
  [ -d "$data" ] || die "user data directory not found at $data (copy examples/user-data there, or set AUTOPILOT_DATA)"
  local dir
  for dir in profile stories library config applications; do
    [ -d "$data/$dir" ] || die "missing $data/$dir"
  done
  [ -f "$data/library/provisional.yml" ] || die "missing $data/library/provisional.yml (it must be a file)"
  [ -d "$data/documents" ] || { mkdir -p "$data/documents"; echo "Created an empty $data/documents/ folder; put the curated upload copies there."; }
}

# --- Processes -------------------------------------------------------------------------
# Each runs in the background with a pid file and a log in runs/services.

svc_pid() {
  local f="$services/$1.pid" pid
  [ -f "$f" ] || return 1
  pid="$(cat "$f")"
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && echo "$pid"
}

# start_svc NAME DIR COMMAND...
start_svc() {
  local name="$1" dir="$2"; shift 2
  mkdir -p "$services" "$dir"
  if svc_pid "$name" >/dev/null; then die "$name is already running (stop it first: scripts/otium.sh down, or acceptance-down)"; fi
  (cd "$dir" && exec nohup "$@" >>"$services/$name.log" 2>&1 </dev/null) &
  echo "$!" >"$services/$name.pid"
}

# Asks politely, then insists; children (Chrome) go too.
stop_svc() {
  local pid kids i
  pid="$(svc_pid "$1")" || { rm -f "$services/$1.pid"; return 0; }
  kids="$(pgrep -P "$pid" 2>/dev/null || true)"
  kill -TERM "$pid" 2>/dev/null || true
  for i in $(seq 1 50); do kill -0 "$pid" 2>/dev/null || break; sleep 0.1; done
  # shellcheck disable=SC2086
  kill -KILL "$pid" $kids 2>/dev/null || true
  rm -f "$services/$1.pid"
  echo "  stopped $1"
}

# wait_up NAME URL: until anything answers at URL (any HTTP status), at most 60 s.
wait_up() {
  local name="$1" url="$2" code i
  for i in $(seq 1 120); do
    code="$(curl -s -o /dev/null -m 2 -w '%{http_code}' "$url" 2>/dev/null || true)"
    [ -n "$code" ] && [ "$code" != 000 ] && return 0
    svc_pid "$name" >/dev/null || die "$name stopped while starting; see $services/$name.log"
    sleep 0.5
  done
  die "$name did not answer at $url within 60 s; see $services/$name.log"
}

# The ports and folders of a stack: the real one, or the acceptance one (`set_stack acceptance`).
set_stack() {
  if [ "${1:-}" = acceptance ]; then
    prefix="acceptance-"; profile="otium-acceptance"
    state="$runs/acceptance"; stack_data="$state/data"
    p_pipeline=8940; p_browser=8941; p_proxy=8942; p_model=4110; p_review=6091
  else
    prefix=""; profile="otium"
    state="$runs"; stack_data="$data"
    p_pipeline=8930; p_browser=8931; p_proxy=8932; p_model=4100; p_review=6090
  fi
  # The ports Hermes, the notifications and the browser use (f_*); with the on-demand
  # start launchd holds them and the services listen 10000 higher (p_*).
  f_pipeline=$p_pipeline; f_proxy=$p_proxy; f_model=$p_model; f_review=$p_review
  front_ports=""
  if [ -z "$prefix" ] && on_demand_installed; then
    p_pipeline=$((f_pipeline + 10000)); p_proxy=$((f_proxy + 10000)); p_model=$((f_model + 10000)); p_review=$((f_review + 10000))
    front_ports="$p_pipeline:$f_pipeline,$p_proxy:$f_proxy,$p_model:$f_model,$p_review:$f_review"
  fi
}

# --- On-demand start ----------------------------------------------------------

launch_agents="${AUTOPILOT_LAUNCH_AGENTS:-$HOME/Library/LaunchAgents}"
launchctl_cmd="${AUTOPILOT_LAUNCHCTL:-launchctl}"
# The acceptance stack's pipeline token: a constant, 64 characters (see read_secrets).
ACCEPTANCE_TOKEN="acacacacacacacacacacacacacacacacacacacacacacacacacacacacacacacac"
# launchd job name and the port it holds.
ON_DEMAND_JOBS=("pipeline:8930" "browser-proxy:8932" "model-proxy:4100" "review:6090")

on_demand_installed() { [ -f "$launch_agents/dev.otium.pipeline.plist" ]; }

# The PATH launchd gives the relay: the folders of the tools the stack runs, then the system's.
on_demand_path() {
  local tool dir path=""
  for tool in node hermes terminal-notifier caffeinate; do
    dir="$(dirname "$(command -v "$tool" 2>/dev/null || echo /usr/bin/true)")"
    case ":$path:" in *":$dir:"*) ;; *) path="${path:+$path:}$dir" ;; esac
  done
  echo "$path:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
}

on_demand_plist() {
  local label="$1" front="$2" back="$3"
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$root/scripts/on-demand-relay.sh</string><string>$back</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(on_demand_path)</string><key>HOME</key><string>$HOME</string></dict>
  <key>inetdCompatibility</key><dict><key>Wait</key><false/></dict>
  <key>Sockets</key>
  <dict><key>Listener</key><dict>
    <key>SockNodeName</key><string>127.0.0.1</string>
    <key>SockServiceName</key><string>$front</string>
  </dict></dict>
  <key>AbandonProcessGroup</key><true/>
  <key>StandardErrorPath</key><string>$services/on-demand-relay.log</string>
</dict>
</plist>
PLIST
}

cmd_on_demand() {
  local action="${1:-}" entry name front label
  case "$action" in
    install)
      check_tools
      check_data
      set_stack
      for name in pipeline browser review; do
        if svc_pid "$name" >/dev/null; then die "the stack is running: otium stop first"; fi
      done
      mkdir -p "$services" "$launch_agents"
      (cd "$root" && node src/cli/main.ts secrets ensure) >&2 || die "could not make the pipeline token in the Keychain"
      # The model proxy's job had an earlier name (lisa) before the rename.
      "$launchctl_cmd" bootout "gui/$(id -u)/dev.otium.lisa" >/dev/null 2>&1 || true
      rm -f "${launch_agents:?}/dev.otium.lisa.plist"
      for entry in "${ON_DEMAND_JOBS[@]}"; do
        name="${entry%%:*}"; front="${entry#*:}"; label="dev.otium.$name"
        "$launchctl_cmd" bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
        on_demand_plist "$label" "$front" "$((front + 10000))" >"$launch_agents/$label.plist"
        "$launchctl_cmd" bootstrap "gui/$(id -u)" "$launch_agents/$label.plist" || die "launchctl could not load $label"
      done
      set_stack
      AUTOPILOT_PIPELINE_TOKEN="$(security find-generic-password -a "$USER" -s otium.pipeline-token -w 2>/dev/null)" || die "the pipeline token is not in the Keychain"
      install_profile
      unset AUTOPILOT_PIPELINE_TOKEN
      echo "On-demand start installed. Open a chat in Hermes.app (profile otium), or the"
      echo "review UI at http://127.0.0.1:$f_review/, and the stack starts by itself (a few seconds);"
      echo "it stops itself after ${AUTOPILOT_IDLE_DOWN_MINUTES:-60} idle minutes."
      ;;
    uninstall)
      set_stack
      "$launchctl_cmd" bootout "gui/$(id -u)/dev.otium.lisa" >/dev/null 2>&1 || true
      rm -f "${launch_agents:?}/dev.otium.lisa.plist"
      for entry in "${ON_DEMAND_JOBS[@]}"; do
        label="dev.otium.${entry%%:*}"
        "$launchctl_cmd" bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
        rm -f "${launch_agents:?}/${label:?}.plist"
      done
      stop_stack
      let_sleep
      echo "On-demand start removed; start the stack with otium start again."
      ;;
    status)
      if on_demand_installed; then echo "On-demand start installed (launchd jobs dev.otium.*)."
      else echo "On-demand start not installed."; fi
      ;;
    *) usage ;;
  esac
}

# No page snapshot goes to disk (it would hold the vault's passwords): --snapshot-mode none,
# and the browser proxy takes the snapshots, which then come back inline. Console messages
# are logged to files, so only errors. No WebMCP: a page would add tools and text of its own
# ahead of its snapshot. The config file makes selectors match visible elements only. An action gets 10 s and a second to settle, as portals are slow.
start_browser() {
  start_svc "${prefix}browser" "$state/staging" node "$playwright_mcp" \
    --browser chrome \
    --user-data-dir "$state/browser-profile" \
    --output-dir "$state/browser-output" \
    --config "$root/scripts/playwright-mcp.json" \
    --snapshot-mode none \
    --codegen none \
    --console-level error \
    --no-webmcp \
    --timeout-action 10000 \
    --timeout-settle 1000 \
    --shared-browser-context \
    --ignore-roots \
    --host 127.0.0.1 --port "$p_browser" \
    --allowed-hosts "127.0.0.1:$p_browser,localhost:$p_browser"
}

# Paths both the pipeline and the review UI read, for this stack.
export_paths() {
  unset AUTOPILOT_RESUMES
  # The acceptance stack's data folder is its own copy of the example user, documents
  # and their rules included; the real stack's is the user's.
  export AUTOPILOT_DATA="$stack_data" \
    AUTOPILOT_DOCUMENTS_CONFIG="$stack_data/documents.yml" \
    AUTOPILOT_DOCUMENTS="$stack_data/documents" \
    AUTOPILOT_PROFILE="$stack_data/profile/personal_profile.yml" \
    AUTOPILOT_STATE_DB="$state/state.db" \
    AUTOPILOT_BOARD_SESSIONS="$state/board-sessions.json" \
    AUTOPILOT_SUMMARY_DIR="$state/summaries" \
    AUTOPILOT_PROOF="$state/proof" \
    AUTOPILOT_BROWSER_UPSTREAM="http://127.0.0.1:$p_browser" \
    AUTOPILOT_NOVNC_URL=""
  # The acceptance stack starts from fixtures, never from the user's autopilot.env.
  [ -n "$prefix" ] && export AUTOPILOT_ENV_FILE="$state/autopilot.env"
  return 0
}

# Arguments: the entry point (src/pipeline/main.ts, or the acceptance one), then NAME=value
# settings for this stack.
start_pipeline() {
  local entry="$1"; shift
  (
    export_paths
    export AUTOPILOT_MODEL_KEY AUTOPILOT_VAULT_KEY AUTOPILOT_PIPELINE_TOKEN
    [ -n "${MAILFLARE_MCP_KEY:-}" ] && export MAILFLARE_MCP_KEY
    [ -n "${AUTOPILOT_IMAP_PASSWORD:-}" ] && export AUTOPILOT_IMAP_PASSWORD
    export AUTOPILOT_PIPELINE_LISTEN="127.0.0.1:$p_pipeline" \
      AUTOPILOT_BROWSER_PROXY="127.0.0.1:$p_proxy" \
      AUTOPILOT_MODEL_API="$MODEL_API" \
      AUTOPILOT_MODEL_PROXY="127.0.0.1:$p_model" \
      AUTOPILOT_MODEL_MODELS="$MODEL_MODELS" \
      AUTOPILOT_MODEL_VISION_MODELS="$MODEL_VISION_MODELS" \
      AUTOPILOT_REVIEW_URL="http://127.0.0.1:$f_review/" \
      AUTOPILOT_FRONT_PORTS="$front_ports" \
      AUTOPILOT_LOGS="$state/logs" \
      AUTOPILOT_STAGING="$state/staging" \
      AUTOPILOT_VAULT="$state/vault.age" \
      AUTOPILOT_NOTIFY=mac \
      AUTOPILOT_KEEP_FOCUS=1 \
      AUTOPILOT_KEEP_AWAKE=1 \
      MAILFLARE_MCP_URL="$MAILFLARE_URL"
    if [ -n "$front_ports" ]; then
      export AUTOPILOT_ACTIVITY_FILE="$services/activity" \
        AUTOPILOT_IDLE_DOWN_MINUTES="${AUTOPILOT_IDLE_DOWN_MINUTES:-60}" \
        AUTOPILOT_IDLE_DOWN_COMMAND="'$root/scripts/otium.sh' down >>'$services/on-demand.log' 2>&1" \
        AUTOPILOT_HERMES_PID_FILES="$services/hermes.pid"
    fi
    [ $# -gt 0 ] && export "$@"
    start_svc "${prefix}pipeline" "$root" node "$entry"
  )
}

# Arguments: NAME=value settings for this stack.
start_review() {
  # Rebuild when the dashboard is missing or older than its source (after a git pull).
  if [ ! -f "$root/web/dist/index.html" ] || [ -n "$(find "$root/web/src" "$root/web/index.html" -newer "$root/web/dist/index.html" -print -quit)" ]; then
    echo "Building the review UI…"; (cd "$root" && npm run build:web >/dev/null)
  fi
  (
    export_paths
    export AUTOPILOT_REVIEW_LISTEN="127.0.0.1:$p_review" \
      AUTOPILOT_HERMES_PROFILE="$profile" \
      AUTOPILOT_HERMES_NAME="${prefix}hermes" \
      AUTOPILOT_SERVICES_DIR="$services" \
      AUTOPILOT_AUTO_APPLY=1 \
      AUTOPILOT_REFRESH_COLLECTION="$([ -z "$prefix" ] && echo 1 || echo 0)" \
      AUTOPILOT_VAULT="$state/vault.age" \
      AUTOPILOT_VAULT_KEYCHAIN=1
    # Where an agent other than Hermes (Claude Code, Antigravity CLI, Codex) started from the
    # dashboard reaches the stack. The token is not in the review UI's environment: it reads it
    # from the Keychain only when it starts such an agent. The acceptance stack's constant token,
    # which protects nothing, is in a file of its own; down deletes it.
    export AUTOPILOT_PIPELINE_MCP_URL="http://127.0.0.1:$f_pipeline/mcp" \
      PLAYWRIGHT_MCP_URL="http://127.0.0.1:$f_proxy/mcp"
    if [ -n "$prefix" ]; then
      (umask 077 && printf '%s' "$AUTOPILOT_PIPELINE_TOKEN" >"$services/${prefix}agent.token")
      export AUTOPILOT_PIPELINE_TOKEN_FILE="$services/${prefix}agent.token"
    else
      export AUTOPILOT_PIPELINE_TOKEN_KEYCHAIN=1
    fi
    if [ -n "$front_ports" ]; then export AUTOPILOT_ACTIVITY_FILE="$services/activity"; fi
    [ $# -gt 0 ] && export "$@"
    start_svc "${prefix}review" "$root" node src/review/main.ts
  )
}

# A read-only copy of hermes/skills (the orchestration and apply skills): Hermes edits
# skills in its external_dirs in place where it can (skill_manage), and must not be able
# to change them. Fresh at every start, so edits to the originals arrive with the next.
copy_skills() {
  local dir="$runs/hermes-skills"
  [ -d "$dir" ] && chmod -R u+w "$dir"
  rm -rf "$dir"
  mkdir -p "$dir"
  cp -R "$root/hermes/skills" "$dir/run"
  chmod -R a-w "$dir/run"
}

# The Hermes profile for this stack, with the token in its .env (0600). Arguments, both
# optional: the profile's name and the path of the pipeline server's tools it reaches.
install_profile() {
  local name="${1:-$profile}" path="${2:-/mcp}"
  copy_skills
  (
    export AUTOPILOT_PIPELINE_TOKEN
    export AUTOPILOT_PIPELINE_MCP_URL="http://127.0.0.1:$f_pipeline$path" \
      PLAYWRIGHT_MCP_URL="http://127.0.0.1:$f_proxy/mcp" \
      AUTOPILOT_BROWSER_PROXY="127.0.0.1:$f_proxy" \
      AUTOPILOT_BROWSER_UPSTREAM="http://127.0.0.1:$p_browser" \
      AUTOPILOT_MODEL_PROXY="127.0.0.1:$f_model" \
      AUTOPILOT_MODEL_MODELS="$MODEL_MODELS" \
      AUTOPILOT_MODEL_VISION_MODELS="$MODEL_VISION_MODELS" \
      AUTOPILOT_RUN_SKILLS="$runs/hermes-skills/run"
    cd "$root" && node src/hermes/main.ts install --home "$hermes_home" --profile "$name" >/dev/null
  ) || die "could not write the Hermes profile $name"
}

stop_stack() {
  local name
  for name in hermes review pipeline browser mock-site mailflare; do stop_svc "$prefix$name"; done
  rm -f "$services/${prefix}agent.token"
}

# --- Mac awake -------------------------------------------------------------------------

# Seconds from now until HH:MM, today or tomorrow. Tests can fix "now" (docs/reference.md).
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
  echo "Keeping the Mac awake until $1 ($((secs / 60)) minutes) and past it until the run completes; plug it in, -s only holds on AC power."
}

# The set GitHub Actions collected, or, when there is none fresh, one collected here with
# the same public-source adapters (no secrets, no logins). A fresh set is completed here:
# the sources it skipped (Workday, whose hosts block GitHub's runners) or could not read
# are read from this Mac. The set the Mac had before is kept as previous.json.gz, for
# first-seen times and reusable details.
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
  echo "Reading the public boards on this Mac…"
  local from="$set"
  [ -f "$prev" ] && from="$prev"
  if (cd "$root" && node src/collect/main.ts collect --out "$set.new" --previous "$from"); then
    mv "$set.new" "$set"
  else
    rm -f "$set.new"
    echo "The local collection failed; tonight's discovery has no fresh postings from the boards." >&2
  fi
}

# --- Commands --------------------------------------------------------------------------

cmd_up() {
  local until="" fetch=1 on_demand=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --until) until="${2:?--until needs HH:MM}"; shift 2 ;;
      --no-fetch) fetch=0; shift ;;
      # The relay's start: no fetch, and nothing to do when the stack already runs.
      --on-demand) on_demand=1; fetch=0; shift ;;
      *) usage ;;
    esac
  done
  [ -z "$until" ] || [[ "$until" =~ ^([01][0-9]|2[0-3]):[0-5][0-9]$ ]] || die "--until wants HH:MM, got $until"
  check_tools
  check_data
  set_stack
  local name running=0
  for name in pipeline browser review; do
    if svc_pid "$name" >/dev/null; then running=$((running + 1)); fi
  done
  if [ "$on_demand" = 1 ]; then
    on_demand_installed || die "--on-demand is for the launchd relay: otium on-demand install"
    [ "$running" = 3 ] && return 0
    # Part of the stack died: start it whole.
    if [ "$running" -gt 0 ]; then stop_stack; fi
    echo "$(date '+%Y-%m-%d %H:%M:%S') on-demand start"
  elif [ "$running" -gt 0 ]; then
    die "the stack is already running (otium stop first)"
  fi
  read_secrets
  [ -n "$AUTOPILOT_PIPELINE_TOKEN" ] || die "no pipeline token in the Keychain (otium.pipeline-token): run otium start again"

  if [ "$fetch" = 1 ]; then refresh_collection; fi

  start_browser
  wait_up browser "http://127.0.0.1:$p_browser/mcp"
  start_pipeline src/pipeline/main.ts AUTOPILOT_CHAT_TARGET="${AUTOPILOT_CHAT_TARGET:-}"
  wait_up pipeline "http://127.0.0.1:$p_pipeline/mcp"
  start_review
  wait_up review "http://127.0.0.1:$p_review/"
  # An on-demand start leaves the profile alone (a Hermes chat is already using it), but
  # still refreshes the skill copies, so edits to the run skill arrive with the next run.
  if [ "$on_demand" = 0 ]; then install_profile; else copy_skills; fi
  forget_secrets

  if [ -n "$until" ]; then keep_awake "$until"; fi
  cat <<EOF
Running (logs in runs/services).
  Start the run: otium run dry   (then otium run live when the drafts look right; or in Hermes.app, profile otium)
  Review (needs-you queue, Stop): http://127.0.0.1:$f_review/
  Browser: the Chrome window Playwright opened on this Mac.
EOF
}

# The daily night (the schedule's job): the stack first when it is down, then the run.
cmd_nightly() {
  local mode="${1:-}"
  case "$mode" in live|dry) ;; *) usage ;; esac
  set_stack
  if ! svc_pid pipeline >/dev/null; then cmd_up; fi
  cmd_run "$mode"
}

schedule_label="dev.otium.nightly"

# The weekday numbers launchd wants (1 Monday ... 7 Sunday) for a days word, one per line; nothing
# for every day. Dies on a word it does not know.
schedule_days() {
  local word="$1" day
  case "$word" in
    ""|daily|every) return 0 ;;
    weekdays) word="mon,tue,wed,thu,fri" ;;
    weekends) word="sat,sun" ;;
  esac
  for day in ${word//,/ }; do
    case "$day" in
      mon) echo 1 ;; tue) echo 2 ;; wed) echo 3 ;; thu) echo 4 ;; fri) echo 5 ;; sat) echo 6 ;; sun) echo 7 ;;
      *) die "schedule days are daily, weekdays, weekends or a list such as mon,wed,fri; got $word" ;;
    esac
  done
}

# The short name of a launchd weekday number (1 Monday ... 7 Sunday).
day_name() {
  case "$1" in
    1) echo mon ;;
    2) echo tue ;;
    3) echo wed ;;
    4) echo thu ;;
    5) echo fri ;;
    6) echo sat ;;
    *) echo sun ;;
  esac
}

schedule_plist() {
  local hour="$1" minute="$2" mode="$3" days="$4" interval day
  if [ -z "$days" ]; then
    interval="<dict><key>Hour</key><integer>$hour</integer><key>Minute</key><integer>$minute</integer></dict>"
  else
    interval="<array>"
    for day in $days; do
      interval+="<dict><key>Weekday</key><integer>$day</integer><key>Hour</key><integer>$hour</integer><key>Minute</key><integer>$minute</integer></dict>"
    done
    interval+="</array>"
  fi
  cat <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$schedule_label</string>
  <key>ProgramArguments</key>
  <array><string>/bin/bash</string><string>$root/scripts/otium.sh</string><string>nightly</string><string>$mode</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>PATH</key><string>$(on_demand_path)</string><key>HOME</key><string>$HOME</string></dict>
  <key>StartCalendarInterval</key>
  $interval
  <key>AbandonProcessGroup</key><true/>
  <key>StandardOutPath</key><string>$services/nightly.log</string>
  <key>StandardErrorPath</key><string>$services/nightly.log</string>
</dict>
</plist>
PLIST
}

cmd_schedule() {
  local plist="$launch_agents/$schedule_label.plist" time="${1:-}" mode="${2:-}" days_word="${3:-}"
  case "$time" in
    off)
      "$launchctl_cmd" bootout "gui/$(id -u)/$schedule_label" >/dev/null 2>&1 || true
      rm -f "$plist"
      echo "No scheduled run."
      ;;
    status|"")
      if [ -f "$plist" ]; then
        local h m md wd=""
        h="$(sed -n 's:.*<key>Hour</key><integer>\([0-9]*\)</integer>.*:\1:p' "$plist" | head -1)"
        m="$(sed -n 's:.*<key>Minute</key><integer>\([0-9]*\)</integer>.*:\1:p' "$plist" | head -1)"
        md="$(sed -n 's:.*<string>nightly</string><string>\([a-z]*\)</string>.*:\1:p' "$plist")"
        wd="$({ grep -o '<key>Weekday</key><integer>[0-9]*' "$plist" || true; } | sed 's:.*>::' | while read -r n; do day_name "$n"; done | paste -sd, -)"
        if [ -z "$wd" ]; then
          printf 'A %s run every day at %02d:%02d.\n' "$md" "$h" "$m"
        else
          printf 'A %s run on %s at %02d:%02d.\n' "$md" "${wd//,/, }" "$h" "$m"
        fi
      else
        echo "No scheduled run."
      fi
      ;;
    *)
      [[ "$time" =~ ^([01][0-9]|2[0-3]):([0-5][0-9])$ ]] || die "schedule wants HH:MM, got $time"
      case "$mode" in live|dry) ;; *) die "schedule wants live or dry after the time" ;; esac
      local hour=$((10#${BASH_REMATCH[1]})) minute=$((10#${BASH_REMATCH[2]})) days
      days="$(schedule_days "$days_word")" || exit 1
      days="$(echo $days)"
      mkdir -p "$services" "$launch_agents"
      "$launchctl_cmd" bootout "gui/$(id -u)/$schedule_label" >/dev/null 2>&1 || true
      schedule_plist "$hour" "$minute" "$mode" "$days" >"$plist"
      "$launchctl_cmd" bootstrap "gui/$(id -u)" "$plist" || die "launchctl could not load $schedule_label"
      if [ -z "$days" ]; then echo "A $mode run every day at $time."; else echo "A $mode run on ${days_word//,/, } at $time."; fi
      echo "The Mac must be awake then; a run missed while it slept starts when it wakes."
      ;;
  esac
}

cmd_run() {
  local mode="${1:-}" message core="${2:-}"
  [ $# -le 2 ] && { [ -z "$core" ] || [ "$core" = --core ]; } || usage
  case "$mode" in
    live) message="Start a live run now." ;;
    dry) message="Start a dry run now." ;;
    *) usage ;;
  esac
  set_stack
  svc_pid pipeline >/dev/null || die "the pipeline is not running: otium start first"
  local name=otium skill=otium-run
  if [ -n "$core" ]; then
    # A profile of its own, so the current pipeline's profile and chats stay as they are.
    name=otium-core skill=otium-core
    read_secrets
    install_profile "$name" /core/mcp
    forget_secrets
  fi
  start_svc hermes "$root" hermes -p "$name" chat -Q -s "$skill" -q "$message"
  echo "Started a $mode run through Hermes; follow it in runs/services/hermes.log or the review UI."
}

cmd_stop() {
  (cd "$root" && AUTOPILOT_STATE_DB="$runs/state.db" AUTOPILOT_SUMMARY_DIR="$runs/summaries" node src/review/stop.ts)
}

# The key goes to age through a file descriptor, never argv; the entries go to this terminal only.
cmd_vault() {
  case "${1:-}" in
    set-default|set|list) cmd_vault_edit "$@"; return ;;
    "") ;;
    *) usage ;;
  esac
  command -v age >/dev/null 2>&1 || die "age is not installed (brew install age)."
  [ -f "$runs/vault.age" ] || die "no vault at $runs/vault.age yet"
  local key
  key="$(security find-generic-password -a "$USER" -s otium.vault -w 2>/dev/null)" ||
    die "no vault key in the Keychain (scripts/keychain-setup.sh vault)."
  age -d -i <(printf '%s\n' "$key") "$runs/vault.age"
}

# The user's passwords into the vault: read twice without echo, handed to node on stdin and
# the key in its environment, never in argv.
cmd_vault_edit() {
  local key pw pw2
  key="$(security find-generic-password -a "$USER" -s otium.vault -w 2>/dev/null)" ||
    die "no vault key in the Keychain (scripts/keychain-setup.sh vault)."
  if [ "$1" != list ]; then
    [ "$1" = set ] && { [ -n "${2:-}" ] || die "vault set needs the site, for example: vault set career55.sapsf.eu"; }
    read -rs -p "Password: " pw; echo >&2
    read -rs -p "Again: " pw2; echo >&2
    [ "$pw" = "$pw2" ] || die "the passwords differ; nothing changed."
  fi
  (cd "$root" && printf '%s\n' "${pw:-}" | AUTOPILOT_VAULT="$runs/vault.age" AUTOPILOT_VAULT_KEY="$key" \
    node src/accounts/vault-cli.ts "$@")
}

cmd_down() {
  set_stack
  stop_stack
  let_sleep
  echo "Stopped; state kept in runs/. The Mac may sleep again."
}

cmd_status() {
  local name pid
  for name in pipeline browser review hermes acceptance-pipeline acceptance-browser acceptance-review acceptance-mock-site acceptance-mailflare acceptance-hermes; do
    if pid="$(svc_pid "$name")"; then echo "  running  $name (pid $pid)"
    elif [ -f "$services/$name.pid" ]; then echo "  exited   $name (see runs/services/$name.log)"; fi
  done
  if pid="$(caffeinate_pid)"; then echo "Mac kept awake (caffeinate pid $pid)."
  elif pid="$(svc_pid pipeline)" && pid="$(pgrep -P "$pid" -x caffeinate)"; then echo "Mac kept awake until the run completes (caffeinate pid $pid)."
  else echo "Mac not kept awake."; fi
  cmd_on_demand status
}

# The acceptance run's inputs: a fresh copy of the fictional user in
# examples/user-data, never the real user's data, so the verdict does not depend on who
# runs it. Arguments: the scratch folder, then the inputs folder (default: the example).
acceptance_scratch() {
  local scratch="$1" inputs="${2:-$root/examples/user-data}" dir
  rm -rf "$scratch"
  mkdir -p "$scratch/data/applications" "$scratch/config"
  for dir in profile stories library config documents; do
    if [ -d "$inputs/$dir" ]; then cp -R "$inputs/$dir" "$scratch/data/$dir"; else mkdir -p "$scratch/data/$dir"; fi
  done
  cp "$inputs/documents.yml" "$scratch/data/documents.yml"
  (cd "$root" && node src/acceptance/curated.ts "$scratch/data") || return 1
  # The mock boards ask for no login, so each counts as logged in.
  local now site sessions=""
  now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for site in linkedin xing stepstone indeed; do
    sessions="$sessions${sessions:+,}\"$site\":{\"status\":\"logged-in\",\"checkedAt\":\"$now\"}"
  done
  printf '{%s}\n' "$sessions" >"$scratch/board-sessions.json"
  # The example's answers plus answers for the mock site's questions. One of its questions
  # (XING_UNANSWERABLE_QUESTION in src/mock-site/boards.ts) stays unanswered on purpose:
  # no fact of the fictional user answers it, so the job must be flagged. Workday 2002's
  # endless questions are answered for every page up to its step cap (15), so it hits the
  # cap, not a question.
  cp "$inputs/answers.yml" "$scratch/answers.yml"
  cat >>"$scratch/answers.yml" <<'ANSWERS'
  # Acceptance only: answers for the mock application site, never the user's.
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
    questions: ["Wie sind Sie auf uns aufmerksam geworden? / How did you find us?"]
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

MOCK_SITE="http://127.0.0.1:4319"
MOCK_MAILFLARE_KEY="acceptance-mailflare-key"

# Where a run's result is kept; the rest of a passed run is removed.
RESULTS="$runs/acceptance-results"

# What the result record says ran the night (result.ts); set by cmd_acceptance, empty values left out.
ACCEPT_META=()

cmd_acceptance() {
  local live=0 message log yes=0 agent=hermes model="" effort=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --live) live=1; shift ;;
      --yes|-y) yes=1; shift ;;
      --agent) agent="${2:-}"; [ -n "$agent" ] || usage; shift 2 ;;
      --model) model="${2:-}"; shift 2 ;;
      --effort) effort="${2:-}"; shift 2 ;;
      clean) cmd_acceptance_clean; return ;;
      verify) shift; (cd "$root" && node src/acceptance/verify-main.ts "$@"); return ;;
      *) usage ;;
    esac
  done
  # The choice is checked before anything starts (an unknown model or effort, an agent that is not there).
  (cd "$root" && node src/acceptance/launch.ts --check --agent "$agent" ${model:+--model "$model"} ${effort:+--effort "$effort"}) || return 2
  if [ "$agent" != hermes ] && ! command -v "${agent/antigravity/agy}" >/dev/null 2>&1; then
    echo "$agent is not on PATH."; return 2
  fi
  # Never prompted by init: a full run costs time and the agent's quota or paid tokens.
  if [ "$live" = 1 ]; then
    echo "A live acceptance run takes about 30 to 60 minutes and uses your agent's quota or paid tokens"
    echo "(${agent}${model:+ with $model}, about an hour of model calls). Nothing real is applied to: every posting is on the mock site."
  else
    echo "A dry acceptance run takes about 20 minutes and uses your agent's quota or paid tokens."
  fi
  if [ "$yes" != 1 ] && [ -t 0 ]; then
    local answer
    read -r -p "Continue? [y/N] " answer
    case "$answer" in y|Y|yes) ;; *) echo "Not started."; return 0 ;; esac
  fi
  check_tools
  local started
  started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  set_stack acceptance
  read_secrets otium.mailflare otium.imap
  # A fresh acceptance stack every time: its own processes, state and Chrome profile.
  stop_stack >/dev/null
  acceptance_scratch "$state"

  start_svc acceptance-mock-site "$root" env MOCK_SITE_PORT=4319 MOCK_SITE_LIST_UNLISTED=1 MOCK_SITE_LOCAL_LINKS=1 MOCK_SITE_ONLY=scenario \
    node src/mock-site/main.ts
  wait_up acceptance-mock-site "$MOCK_SITE/__mock/flows"
  start_svc acceptance-mailflare "$root" env MOCK_SITE_URL="$MOCK_SITE" MOCK_MAILFLARE_PORT=4320 \
    MOCK_MAILFLARE_KEY="$MOCK_MAILFLARE_KEY" MOCK_MAILFLARE_MAILBOXES=autopilot@mailflare.mock \
    node src/mock-site/mailflare-main.ts
  wait_up acceptance-mailflare "http://127.0.0.1:4320/mcp"
  start_browser
  wait_up acceptance-browser "http://127.0.0.1:$p_browser/mcp"
  MAILFLARE_URL="http://127.0.0.1:4320/mcp"
  MAILFLARE_MCP_KEY="$MOCK_MAILFLARE_KEY"
  start_pipeline src/acceptance/pipeline.ts \
    AUTOPILOT_ACCEPTANCE_DIR="$state/config" \
    AUTOPILOT_ANSWERS="$state/answers.yml" \
    AUTOPILOT_COLLECTED="$state/no-collected-set.json.gz" \
    AUTOPILOT_GREENHOUSE_API="$MOCK_SITE/api/greenhouse/v1" \
    AUTOPILOT_WORKDAY_API="$MOCK_SITE/api/workday" \
    AUTOPILOT_PERSONIO_API="$MOCK_SITE/api/personio/{board}" \
    AUTOPILOT_GREENHOUSE_BOARDS="$MOCK_SITE/greenhouse" \
    AUTOPILOT_WORKDAY_BOARDS="$MOCK_SITE/workday/mockcorp" \
    AUTOPILOT_PERSONIO_BOARDS="$MOCK_SITE/personio/mockgmbh" \
    AUTOPILOT_LINKEDIN_BOARDS="$MOCK_SITE/boards/linkedin" \
    AUTOPILOT_XING_BOARDS="$MOCK_SITE/boards/xing" \
    AUTOPILOT_STEPSTONE_BOARDS="$MOCK_SITE/boards/stepstone" \
    AUTOPILOT_INDEED_BOARDS="$MOCK_SITE/boards/indeed" \
    AUTOPILOT_WORKDAY_MAIL_FROM=no-reply@mockcorp.myworkday.mock \
    AUTOPILOT_MAIL=mailflare \
    AUTOPILOT_CHAT_TARGET= \
    AUTOPILOT_CHAT_COMMAND= \
    AUTOPILOT_NOTIFY=off
  wait_up acceptance-pipeline "http://127.0.0.1:$p_pipeline/mcp"
  # No notification reaches the user's Mac during the run, from either process.
  start_review AUTOPILOT_ANSWERS="$state/answers.yml" AUTOPILOT_NOTIFY=off AUTOPILOT_CHAT_COMMAND= AUTOPILOT_CHAT_TARGET= \
    AUTOPILOT_AGENT="$agent" AUTOPILOT_AGENT_MODEL="$model" AUTOPILOT_AGENT_EFFORT="$effort" AUTOPILOT_LOOP=0
  wait_up acceptance-review "http://127.0.0.1:$p_review/"
  install_profile "$profile" /core/mcp
  forget_secrets

  cat <<EOF
Acceptance processes are up (the real ones are untouched).
  Review: http://127.0.0.1:$p_review/   Mock site: $MOCK_SITE/__mock/submissions
  Scratch user data and state: $state
EOF
  if [ "$live" = 1 ]; then
    message="Start a live run now. This is the acceptance run: every posting is on the mock application site, so submit for real."
  else
    message="Start a dry run now. This is the acceptance run against the mock application site."
  fi
  # Keeps the Mac awake while the agent works, until this script exits.
  (caffeinate -i -m -s -w $$ >/dev/null 2>&1 &)
  log="$state/$agent-$(date +%Y%m%d-%H%M%S).log"
  echo "Starting the $([ "$live" = 1 ] && echo live || echo dry) run through ${agent}; its answer goes to $log."
  acceptance_agent "$message" "$log"
  ACCEPT_META=(--agent "$agent" --started "$started")
  local version commit
  version="$(${agent/antigravity/agy} --version 2>/dev/null | head -n 1 || true)"
  commit="$(git -C "$root" rev-parse --short HEAD 2>/dev/null || true)"
  [ -n "$version" ] && ACCEPT_META+=(--agent-version "$version")
  [ -n "$commit" ] && ACCEPT_META+=(--commit "$commit")
  if [ "$agent" = hermes ]; then
    [ -n "${MODEL_MODELS%%,*}" ] && ACCEPT_META+=(--model "${MODEL_MODELS%%,*}")
  else
    [ -n "$model" ] && ACCEPT_META+=(--model "$model")
    [ -n "$effort" ] && ACCEPT_META+=(--effort "$effort")
  fi
  ACCEPT_META+=(--keep-dir "$RESULTS" --answer "$log")
  # The night's verdict first, then (live only: a dry run flags nothing) the user's morning
  # and the verdict after the same agent resumed.
  local rc=0
  echo; echo "== The night =="
  cmd_acceptance_check || rc=1
  if [ "$live" = 1 ]; then
    echo; echo "== The morning: the user acts, the same agent resumes =="
    cmd_acceptance_morning || rc=1
    acceptance_agent "Start a live run now. This is the acceptance run's morning: jobs the user handed back carry over to it; submit for real." "$state/$agent-morning-$(date +%Y%m%d-%H%M%S).log"
    cmd_acceptance_check --stage morning || rc=1
  fi
  acceptance_finish "$rc"
  return "$rc"
}

# Arguments: the message, the file its answer goes to. Runs the chosen agent with the core
# run's skill until it ends.
acceptance_agent() {
  local message="$1" log="$2" rc_launch
  if [ "$agent" = hermes ]; then
    (cd "$root" && hermes -p "$profile" chat -Q -s otium-core -q "$message") 2>&1 | tee "$log" || true
    return 0
  fi
  rc_launch=0
  (cd "$root" && AUTOPILOT_AGENT_COMMAND="${AUTOPILOT_AGENT_COMMAND:-}" AUTOPILOT_PIPELINE_MCP_URL="http://127.0.0.1:$f_pipeline/core/mcp" PLAYWRIGHT_MCP_URL="http://127.0.0.1:$f_proxy/mcp" \
    AUTOPILOT_PIPELINE_TOKEN="$ACCEPTANCE_TOKEN" \
    node src/acceptance/launch.ts --agent "$agent" ${model:+--model "$model"} ${effort:+--effort "$effort"} --dir "$state/agent" --message "$message") 2>&1 | tee "$log" || true
  rc_launch="${PIPESTATUS[0]}"
  if [ "$rc_launch" = 3 ]; then
    echo "Start the run in ${agent} now (the stack is up: pipeline 127.0.0.1:$f_pipeline/core/mcp, browser 127.0.0.1:$f_proxy). Say: $message"
    if [ -t 0 ]; then read -r -p "Press Enter when the agent has finished: " _; fi
  fi
}

# After a run only the result stays: the stack is stopped and the scratch state, the Chrome
# profile, the services' logs and the Hermes profile's sessions are removed. A run that
# failed keeps them for finding out why; so does the keep setting (docs/reference.md).
acceptance_finish() {
  if [ "$1" != 0 ] || [ "${AUTOPILOT_ACCEPTANCE_KEEP:-}" = 1 ]; then
    echo "The acceptance files stay in $state ($([ "$1" != 0 ] && echo "a criterion failed" || echo "AUTOPILOT_ACCEPTANCE_KEEP=1")); '$0 acceptance clean' removes them."
    return 0
  fi
  stop_stack
  acceptance_remove_files
  hermes -p "$profile" sessions prune --after 2000-01-01 --yes >/dev/null 2>&1 || true
  echo "Acceptance passed. Only the result stays, in $RESULTS."
}

acceptance_remove_files() {
  [ -n "$state" ] && [ "$state" != "$runs" ] || die "refusing to remove '$state'"
  rm -rf "$state" "$services"/acceptance-*
}

# Removes everything an acceptance run leaves, the kept results and the Hermes acceptance profile too.
cmd_acceptance_clean() {
  set_stack acceptance
  stop_stack
  acceptance_remove_files
  rm -rf "$RESULTS"
  if command -v hermes >/dev/null 2>&1; then
    hermes profile delete -y "$profile" >/dev/null 2>&1 || true
    # Hermes marks a deleted profile with a file in profiles/.deleted and refuses to make one of
    # the same name while it stands, so the next run's install would fail ("Deletion ... did not
    # finish"). The profile is scratch for acceptance only; finish its deletion here.
    local profiles="${HERMES_HOME:-$HOME/.hermes}/profiles"
    rm -f "$profiles/.deleted/$profile"
    rm -rf "${profiles:?}/$profile"
  fi
  echo "Acceptance files, results and the Hermes profile $profile are removed."
}

cmd_acceptance_check() {
  set_stack acceptance
  (cd "$root" && node src/acceptance/check-main.ts --site "$MOCK_SITE" --data "$stack_data" --pipeline "$state/config/pipeline.yml" --review "http://127.0.0.1:$p_review/" --morning "$state/morning.json" --result "$state/result.json" ${ACCEPT_META[@]+"${ACCEPT_META[@]}"} "$@")
}

# The user's morning through the dashboard's core commands: it solves, answers and hands
# jobs back; the acceptance run then starts the same agent again.
cmd_acceptance_morning() {
  set_stack acceptance
  (cd "$root" && node src/acceptance/morning.ts --site "$MOCK_SITE" --review "http://127.0.0.1:$p_review/" --data "$stack_data" --out "$state/morning.json")
}

cmd_acceptance_down() {
  set_stack acceptance
  stop_stack
  echo "Acceptance processes stopped; the real ones are untouched."
}

# Hermes keys every chat to its profile's name, so after the profile moves, a chat saved under
# the old name is refused on restore ("route mismatch", shown to the user as storage_unavailable).
# This renames the profile in the chat rows (not in message text) of the moved profile's state.db,
# after a backup. It never runs while that profile's gateway is up: Hermes would write over it.
migrate_hermes_chats() {
  local profile="$hermes_home/profiles/otium" db pid backup n
  db="$profile/state.db"
  [ -f "$db" ] || return 0
  command -v sqlite3 >/dev/null 2>&1 || return 0
  n="$(sqlite3 "$db" "select count(*) from sessions where session_key like 'agent:job-autopilot:%'" 2>/dev/null || echo 0)"
  [ "$n" -gt 0 ] || return 0
  pid="$(sed -n 's/.*"pid": *\([0-9][0-9]*\).*/\1/p' "$profile/gateway.lock" 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    echo "Hermes: $n chats still carry the old profile name; stop the Hermes gateway (pid $pid), then run migrate again." >&2
    return 1
  fi
  backup="$db.before-rename-$(date +%Y%m%d-%H%M%S)"
  sqlite3 "$db" ".backup '$backup'" || return 1
  sqlite3 "$db" <<'SQL' || { echo "Hermes: rename failed, state.db is unchanged (backup: $backup)" >&2; return 1; }
begin;
update sessions set session_key = replace(session_key, 'job-autopilot', 'otium'),
  origin_json = replace(origin_json, 'job-autopilot', 'otium'),
  profile_name = replace(profile_name, 'job-autopilot', 'otium');
update gateway_routing set session_key = replace(session_key, 'job-autopilot', 'otium'),
  entry_json = replace(entry_json, 'job-autopilot', 'otium');
update state_meta set value = replace(value, 'job-autopilot', 'otium') where key like 'gateway.local_policy.v1:%';
commit;
SQL
  echo "Hermes: $n chats renamed to the otium profile (backup: $backup)"; moved=1
}

# Moves what the project's earlier name (job-autopilot) left on this Mac to the Otium names:
# Keychain secrets are copied (the old ones stay until you delete them), the launchd jobs and
# the Hermes profile and its chats are moved. Safe to run again; it does nothing on a fresh install.
cmd_migrate() {
  local old new service secret moved=0 status=0
  for service in model mailflare imap vault; do
    old="job-autopilot.$service"; new="otium.$service"
    [ "$service" = model ] && old="job-autopilot.lisa"
    security find-generic-password -a "$USER" -s "$new" >/dev/null 2>&1 && continue
    secret="$(security find-generic-password -a "$USER" -s "$old" -w 2>/dev/null)" || continue
    # The secret goes to `security -i` on stdin, never into argv where `ps` would show it.
    secret="${secret//\\/\\\\}"; secret="${secret//\"/\\\"}"
    printf 'add-generic-password -U -a "%s" -s "%s" -w "%s"\n' "$USER" "$new" "$secret" | security -i >/dev/null 2>&1 &&
      { echo "Keychain: copied $old to $new"; moved=1; }
  done
  # The model key was stored as otium.lisa before the rename (the readers fall back to it, so this only tidies up).
  if ! security find-generic-password -a "$USER" -s otium.model >/dev/null 2>&1 &&
    secret="$(security find-generic-password -a "$USER" -s otium.lisa -w 2>/dev/null)"; then
    secret="${secret//\\/\\\\}"; secret="${secret//\"/\\\"}"
    printf 'add-generic-password -U -a "%s" -s "%s" -w "%s"\n' "$USER" otium.model "$secret" | security -i >/dev/null 2>&1 &&
      { echo "Keychain: copied otium.lisa to otium.model"; moved=1; }
  fi
  unset secret
  local plist
  for plist in "$launch_agents"/dev.job-autopilot.*.plist; do
    [ -e "$plist" ] || continue
    "$launchctl_cmd" bootout "gui/$(id -u)" "$plist" >/dev/null 2>&1 || true
    rm -f "$plist"; echo "launchd: removed $(basename "$plist")"; moved=1
  done
  if [ -d "$hermes_home/profiles/job-autopilot" ] && [ ! -e "$hermes_home/profiles/otium" ]; then
    mv "$hermes_home/profiles/job-autopilot" "$hermes_home/profiles/otium"; echo "Hermes: profile moved to profiles/otium"; moved=1
  fi
  migrate_hermes_chats || status=1
  if [ "$moved" = 1 ]; then
    echo "Done. Run 'otium start' (and the on-demand install or schedule again, if you used them) to start under the new names."
  else
    echo "Nothing to migrate."
  fi
  return "$status"
}

case "${1:-}" in
  migrate) cmd_migrate ;;
  up) shift; cmd_up "$@" ;;
  run) shift; cmd_run "$@" ;;
  nightly) shift; cmd_nightly "$@" ;;
  schedule) shift; cmd_schedule "$@" ;;
  stop) cmd_stop ;;
  vault) shift; cmd_vault "$@" ;;
  down) cmd_down ;;
  status) cmd_status ;;
  on-demand) shift; cmd_on_demand "$@" ;;
  acceptance) shift; cmd_acceptance "$@" ;;
  acceptance-check) shift; cmd_acceptance_check "$@" ;;
  acceptance-morning) cmd_acceptance_morning ;;
  acceptance-down) cmd_acceptance_down ;;
  refresh-collection) refresh_collection ;;
  *) usage ;;
esac
