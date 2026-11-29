// Starts the pipeline MCP server: on stdio, or over Streamable HTTP when it runs as its own
// process (#52; scripts/otium.sh up).
// AUTOPILOT_PIPELINE_LISTEN (host:port, for example 0.0.0.0:8930) serves MCP at
//   http://host:port/mcp instead of stdio; every request must carry
//   `Authorization: Bearer $AUTOPILOT_PIPELINE_TOKEN` (at least 32 characters, made by the
//   launcher), and the server refuses to start without it. The token is removed from the
//   environment once read. It logs `pipeline MCP listening on <url>` to stderr.
// AUTOPILOT_STATE_DB sets the state database path (default: runs/state.db).
// AUTOPILOT_DATA sets the user data directory (default: user; see src/config/data-dir.ts
//   and ADR 0001): profile, stories, library, config, applications and tracker.
// AUTOPILOT_PROFILE sets the user's profile, read for its logistics and skills
//   (default: $AUTOPILOT_DATA/profile/personal_profile.yml).
// AUTOPILOT_SEARCH sets the search config (default: search.yml).
// The user's application tracker is otium.db in $AUTOPILOT_DATA (src/tracker/tracker.ts); discovery reads it.
// AUTOPILOT_REGISTRY_SEEDS sets the folder of vendored registry seed lists
//   (default: registry/seeds); AUTOPILOT_COMPANIES the hand-edited company list
//   (default: companies.yml).
// AUTOPILOT_COLLECTED sets the collected set the scheduled collection made, downloaded
//   by scripts/fetch-collection.sh (default: runs/collected/collected.json.gz).
// AUTOPILOT_GREENHOUSE_API, AUTOPILOT_LEVER_API (both Lever regions), AUTOPILOT_ASHBY_API,
//   AUTOPILOT_SMARTRECRUITERS_API, AUTOPILOT_WORKDAY_API (in place of each tenant's
//   own origin), AUTOPILOT_JOIN_API, AUTOPILOT_WORKABLE_API and AUTOPILOT_PERSONIO_API,
//   AUTOPILOT_RECRUITEE_API, AUTOPILOT_SOFTGARDEN_API, AUTOPILOT_DVINCI_API (each a
//   template whose {board} is the account name) set the source API base URLs (tests
//   point them at fixtures). AUTOPILOT_BUNDESAGENTUR_API sets the Jobsuche service base.
// AUTOPILOT_RESUMES overrides AUTOPILOT_DATA (its older name); tailoring runs the cv/
//   scripts in it and writes its applications/ and library/provisional.yml.
// AUTOPILOT_CV_TIMEOUT_MS sets how long one CV command may run (default: 300000), and
//   AUTOPILOT_CV_SCRIPT the CV program (default: src/cv/main.ts; tests use a fake).
// AUTOPILOT_DOCUMENTS_CONFIG sets the upload rules (default: $AUTOPILOT_DATA/documents.yml),
//   AUTOPILOT_DOCUMENTS the curated documents folder (default: $AUTOPILOT_DATA/documents) and
//   AUTOPILOT_STAGING the folder each job's uploads are staged in (default: runs/staging).
// AUTOPILOT_ANSWERS sets the user's approved screening answers (default: $AUTOPILOT_DATA/answers.yml); the
//   profile at AUTOPILOT_PROFILE is also read for its application_details.
// AUTOPILOT_RUNBOOKS sets the runbooks folder, one {system}.yml per application system
//   (default: runbooks), and AUTOPILOT_PROOF where submission proof and flag screenshots
//   are saved (default: runs/proof). AUTOPILOT_{SYSTEM}_BOARDS (AUTOPILOT_GREENHOUSE_BOARDS,
//   AUTOPILOT_WORKDAY_BOARDS, ...) replaces that runbook's hosts in apply URLs, for the open
//   check and the URL the browser opens (tests and the acceptance run point them at the
//   mock application site's /greenhouse, /workday/mockcorp and /personio/mockgmbh).
// AUTOPILOT_PIPELINE sets the pipeline config: run window, per-site caps and pacing
//   (default: $AUTOPILOT_DATA/pipeline.yml; the spec's values when the file does not exist).
// AUTOPILOT_PACING_RANDOM fixes where each pacing gap falls between its bounds, a
//   number from 0 (min_gap_seconds) to 1 (max_gap_seconds), for tests and replays.
// AUTOPILOT_MODEL_API sets the OpenAI-compatible base URL of the model endpoint (for example
//   https://openrouter.ai/api/v1; no default) and turns on the controller and proxy;
//   AUTOPILOT_MODEL_KEY is the key the proxy adds to every call. AUTOPILOT_MODEL_PROXY sets
//   where the proxy listens, host:port (default 127.0.0.1:4100); the agent harness uses it
//   as its model provider. AUTOPILOT_MODEL_MODELS and AUTOPILOT_MODEL_VISION_MODELS name the
//   model chains, comma lists (no default; or the single AUTOPILOT_MODEL_MODEL and
//   AUTOPILOT_MODEL_VISION_MODEL); see src/model-proxy/models.ts. Each setting also reads its older
//   AUTOPILOT_LISA_ name. AUTOPILOT_SUMMARY_DIR sets where every run
//   writes its summary when it finishes or stops, {run id}.md and .json (default: runs/summaries).
//   AUTOPILOT_MODEL_TIME_SCALE runs the controller's clock faster, for tests (default 1).
// AUTOPILOT_VAULT sets the age-encrypted vault (default: runs/vault.age) and
//   AUTOPILOT_VAULT_KEY the age identity that opens it (AGE-SECRET-KEY-1...).
// AUTOPILOT_BROWSER_UPSTREAM sets Playwright MCP's origin (for example http://browser:8931)
//   and turns on the browser proxy, which the agent harness uses as its Playwright MCP
//   server; AUTOPILOT_BROWSER_PROXY sets where it listens, host:port (default
//   127.0.0.1:8932). It removes vault passwords from every answer, lets fill_password
//   type in the agent's browser session, and refuses what the job-board rules forbid
//   (src/boards/guard.ts: LinkedIn read only outside the Easy Apply modal of the job being
//   applied to, stopped boards left alone, no
//   login typed). AUTOPILOT_LINKEDIN_BOARDS, AUTOPILOT_XING_BOARDS, AUTOPILOT_STEPSTONE_BOARDS
//   and AUTOPILOT_INDEED_BOARDS replace a job board's origin in its search pages (the mock
//   site's /boards/{site}).
// The mailbox get_verification and the reply tools read: AUTOPILOT_IMAP_HOST,
//   AUTOPILOT_IMAP_PORT, AUTOPILOT_IMAP_USER and AUTOPILOT_IMAP_PASSWORD for IMAP, or
//   MAILFLARE_MCP_URL and MAILFLARE_MCP_KEY for Mailflare; AUTOPILOT_MAIL (imap, mailflare,
//   none) chooses when both are set (src/accounts/mail.ts). AUTOPILOT_{SYSTEM}_MAIL_FROM (a comma-separated
//   list of addresses or @domains) replaces that runbook's mail_from, for the mock site.
//   The vault key and the mail password or key are removed from the environment once read, so no cv
//   command the server starts inherits them.
// AUTOPILOT_LOGS sets the folder the agent harness writes its logs and step screenshots to
//   (default: runs/logs); retention deletes files in it after 15 days.
// AUTOPILOT_CHAT_TARGET sends a message when a job needs the user outside the run window
//   (#24) with `hermes send --to <target>` (a messaging platform Hermes is configured
//   for); AUTOPILOT_CHAT_COMMAND, a shell command that gets the message on its stdin,
//   takes precedence. Without either the message goes to stderr. AUTOPILOT_NOVNC_URL and
//   AUTOPILOT_REVIEW_URL are the links the message carries (default: no noVNC link, since
//   Chrome runs on the Mac, and http://127.0.0.1:6090/). While the user holds a tab
//   (review UI Resolve) or after the run was stopped the browser proxy refuses every call.
// AUTOPILOT_KEEP_AWAKE=1 keeps the Mac awake while a run runs (src/pipeline/awake.ts).
// On-demand start (#105): AUTOPILOT_ACTIVITY_FILE is touched by every request the local
//   servers answer; with AUTOPILOT_IDLE_DOWN_MINUTES (or _SECONDS, for tests) the pipeline
//   runs AUTOPILOT_IDLE_DOWN_COMMAND (scripts/otium.sh down) once the file is that old,
//   no run is running and no pid file in AUTOPILOT_HERMES_PID_FILES (comma list) names a
//   live process. AUTOPILOT_FRONT_PORTS: see src/pipeline/loopback.ts.
// AUTOPILOT_KEEP_FOCUS=1 (the launcher sets it on the Mac) gives the focus back to the app
//   The user was in whenever an agent browser call brought Chrome to the front (#106).
// AUTOPILOT_NOW fixes the clock to an ISO timestamp, for tests and replays.

import { closeIdleTabs } from "../applying/tab-cleanup.ts";
import { PlaywrightTabs } from "../review/tabs.ts";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { BrowserProxy } from "../accounts/browser-proxy.ts";
import { mailSourceFromEnv } from "../accounts/mail.ts";
import { Vault } from "../accounts/vault.ts";

import { boardGuard, noLocalFiles, notTheReviewUi } from "../boards/guard.ts";
import { apisFromEnv, clockFromEnv } from "../discovery/adapters.ts";
import { defaultDiscoveryConfig } from "../discovery/discover.ts";
import { dataPaths } from "../config/data-dir.ts";
import { applyOrigins, defaultApplyingConfig } from "../applying/apply.ts";
import { easyApplyHold } from "../applying/landing.ts";
import { defaultStagingConfig } from "../documents/staging.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { modelProxyFromEnv } from "../model-proxy/run.ts";
import { watchIdleDown } from "./activity.ts";
import { focusKeeperFromEnv } from "../accounts/focus.ts";
import { browserGuard } from "../review/handoff.ts";
import { watchAwake } from "./awake.ts";
import { announceRunEnd, defaultChatLinks, notifierFromEnv } from "../review/notify.ts";
import { defaultLogsDir } from "../retention/retention.ts";
import { defaultSummaryDir, summariseRunEnds } from "../review/summary.ts";
import { defaultTailoringConfig } from "../tailoring/tailor.ts";
import { MIN_TOKEN_LENGTH, servePipelineHttp, type PipelineHttp } from "./http.ts";
import { createPipelineServer, newProcessState } from "./server.ts";
import { RunStore } from "./store.ts";
import { errorMessage } from "../util/error.ts";

const env = process.env;
const now = clockFromEnv(env);

// Checked before anything listens: the HTTP endpoint never runs without its token.
const listen = env["AUTOPILOT_PIPELINE_LISTEN"];
const pipelineToken = env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
delete env["AUTOPILOT_PIPELINE_TOKEN"];
if (listen && pipelineToken.length < MIN_TOKEN_LENGTH) {
  console.error(`pipeline: AUTOPILOT_PIPELINE_LISTEN is set but AUTOPILOT_PIPELINE_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters; refusing to serve MCP over HTTP without it`);
  process.exit(1);
}

const statePath = env["AUTOPILOT_STATE_DB"] ?? "runs/state.db";
const store = new RunStore(statePath, now);
const fixedRandom = env["AUTOPILOT_PACING_RANDOM"];
if (fixedRandom !== undefined && !(Number(fixedRandom) >= 0 && Number(fixedRandom) <= 1)) {
  throw new Error(`AUTOPILOT_PACING_RANDOM is not a number from 0 to 1: ${fixedRandom}`);
}
const limits = new SiteLimits(statePath, now, fixedRandom === undefined ? Math.random : () => Number(fixedRandom));
const data = dataPaths(env);
const profilePath = data.profilePath;
const timeout = Number(env["AUTOPILOT_CV_TIMEOUT_MS"]);
const modelProxy = await modelProxyFromEnv(env, store);
const idleDown = env["AUTOPILOT_IDLE_DOWN_SECONDS"]
  ? Number(env["AUTOPILOT_IDLE_DOWN_SECONDS"]) * 1000
  : env["AUTOPILOT_IDLE_DOWN_MINUTES"]
    ? Number(env["AUTOPILOT_IDLE_DOWN_MINUTES"]) * 60_000
    : 0;
if (idleDown > 0 && env["AUTOPILOT_ACTIVITY_FILE"] && env["AUTOPILOT_IDLE_DOWN_COMMAND"]) {
  watchIdleDown({
    store,
    activityFile: env["AUTOPILOT_ACTIVITY_FILE"],
    idleMs: idleDown,
    hermesPidFiles: (env["AUTOPILOT_HERMES_PID_FILES"] ?? "").split(",").filter(Boolean),
    command: env["AUTOPILOT_IDLE_DOWN_COMMAND"],
    checkMs: Math.min(60_000, Math.max(200, idleDown / 4)),
  });
}
// The launcher has the Mac kept awake until the run completes, whatever the hour.
if (env["AUTOPILOT_KEEP_AWAKE"] === "1") watchAwake(store, Number(env["AUTOPILOT_KEEP_AWAKE_CHECK_MS"]) || undefined);
// Every run that ends (finished or stopped, for any reason) leaves its summary file (#25).
summariseRunEnds(store, env["AUTOPILOT_SUMMARY_DIR"] ?? defaultSummaryDir, now, () => modelProxy?.controller.snapshot() ?? null);
const vault = new Vault(env["AUTOPILOT_VAULT"] ?? "runs/vault.age", env["AUTOPILOT_VAULT_KEY"] || null, now);
const mail = mailSourceFromEnv(env);
delete env["AUTOPILOT_VAULT_KEY"];
const upstream = env["AUTOPILOT_BROWSER_UPSTREAM"];

/** The review UI's ports: the one AUTOPILOT_REVIEW_URL names and, on-demand, the port it is bound to behind it. */
function reviewPorts(e: Record<string, string | undefined>): number[] {
  let front = 0;
  try {
    front = Number(new URL(e["AUTOPILOT_REVIEW_URL"] ?? "http://127.0.0.1:6090/").port || 80);
  } catch {
    front = 6090;
  }
  const bound = (e["AUTOPILOT_FRONT_PORTS"] ?? "")
    .split(",")
    .map((pair) => pair.trim().split(":").map(Number))
    .filter((pair) => pair[1] === front)
    .map((pair) => pair[0] as number);
  return [front, ...bound];
}
const pipelineConfig = data.pipelinePath;
const origins = applyOrigins(env);
const stagingDir = env["AUTOPILOT_STAGING"] ?? defaultStagingConfig.stagingDir;
const browser = upstream
  ? new BrowserProxy(
      upstream,
      () => vault.secrets(),
      notTheReviewUi(
        reviewPorts(env),
        noLocalFiles(stagingDir, boardGuard({ limits, configPath: pipelineConfig, origins, requirePermits: env["AUTOPILOT_BOARD_PERMITS"] !== "off", easyApply: () => easyApplyHold(store, stagingDir) })),
      ),
      browserGuard(store),
      focusKeeperFromEnv(env),
    )
  : null;
if (browser) {
  const [host, port] = splitHostPort(env["AUTOPILOT_BROWSER_PROXY"] ?? "127.0.0.1:8932", "AUTOPILOT_BROWSER_PROXY");
  await browser.listen(port, host);
}
// Where the user is told about jobs that need them, queued jobs and run ends (#24, #102).
const chat = {
  notifier: notifierFromEnv(env),
  links: {
    novnc: env["AUTOPILOT_NOVNC_URL"] ?? defaultChatLinks.novnc,
    review: env["AUTOPILOT_REVIEW_URL"] ?? defaultChatLinks.review,
  },
};
// One server per MCP session: over HTTP each session (Hermes, a reconnect) gets its own.
// They share the store, the model controller, the browser proxy and the process state (the
// per-host limiters and the background discovery read).
const processState = newProcessState();
const makeServer =() => createPipelineServer(store, {
  profilePath,
  searchPath: env["AUTOPILOT_SEARCH"] ?? defaultDiscoveryConfig.searchPath,
  dataDir: data.dataDir,
  seedsDir: env["AUTOPILOT_REGISTRY_SEEDS"] ?? defaultDiscoveryConfig.seedsDir,
  companiesPath: env["AUTOPILOT_COMPANIES"] ?? defaultDiscoveryConfig.companiesPath,
  collectedPath: env["AUTOPILOT_COLLECTED"] ?? defaultDiscoveryConfig.collectedPath,
  apis: apisFromEnv(env),
  now,
}, {
  ...defaultTailoringConfig,
  dataDir: data.dataDir,
  ...(env["AUTOPILOT_CV_SCRIPT"] ? { cvScript: env["AUTOPILOT_CV_SCRIPT"] } : {}),
  profilePath,
  ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
}, {
  configPath: pipelineConfig,
  limits,
  now,
  ...(env["AUTOPILOT_BOARD_SESSIONS"] ? { boardSessions: env["AUTOPILOT_BOARD_SESSIONS"] } : {}),
}, modelProxy, {
  answersPath: data.answersPath,
  profilePath,
}, {
  configPath: data.documentsConfigPath,
  documentsDir: data.documentsDir,
  stagingDir,
}, {
  runbooksDir: env["AUTOPILOT_RUNBOOKS"] ?? defaultApplyingConfig.runbooksDir,
  proofDir: env["AUTOPILOT_PROOF"] ?? defaultApplyingConfig.proofDir,
  origins,
}, {
  vault,
  browser,
  mail: mail.source,
  mailFrom: mailSenders(env),
}, env["AUTOPILOT_LOGS"] ?? defaultLogsDir, chat, processState);

// The end of every run is announced once, from this process (#102).
store.lifecycle.onRunEnd((run) => {
  const jobs = store.jobs.inRun(run.id);
  const count = (state: string): number => jobs.filter((j) => j.state === state).length;
  announceRunEnd(chat.notifier, chat.links, pipelineConfig, now, {
    dryRun: run.dryRun,
    applyOnly: run.applyOnly,
    status: run.status === "finished" ? "finished" : "stopped",
    stopReason: run.stopReason,
    counts: { submitted: count("submitted"), needsYou: count("needs-you"), queued: count("queued") },
  });
});

// A run that ends closes the tabs no job needs any more (the needs-you and applying ones
// stay), to keep Chrome's memory down. AUTOPILOT_CLOSE_TABS=0 keeps every tab.
if (upstream && env["AUTOPILOT_CLOSE_TABS"] !== "0") {
  store.lifecycle.onRunEnd(() => {
    const tabs = new PlaywrightTabs(upstream);
    void closeIdleTabs(store, tabs)
      .then((n) => n > 0 && console.error(`run end: closed ${n} tab(s) no job needs`))
      .catch((error: unknown) => console.error(`run end: tabs not closed: ${errorMessage(error)}`))
      .finally(() => void tabs.close());
  });
}

let http: PipelineHttp | null = null;
const stdio = listen ? null : makeServer();

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  await stdio?.close();
  await http?.close();
  await modelProxy?.proxy.close();
  await browser?.close();
  store.close();
  limits.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

if (listen) {
  const [host, port] = splitHostPort(listen, "AUTOPILOT_PIPELINE_LISTEN");
  http = await servePipelineHttp({ host, port, token: pipelineToken, makeServer });
  console.error(`pipeline MCP listening on ${http.url}`);
} else {
  await stdio?.connect(new StdioServerTransport());
  // The client closed its end (Hermes or a test harness disconnecting): exit at once, as an
  // MCP stdio server should, instead of waiting to be killed.
  process.stdin.once("end", () => void shutdown());
}

/** The senders from AUTOPILOT_{SYSTEM}_MAIL_FROM: AUTOPILOT_WORKDAY_MAIL_FROM sets workday's. */
function mailSenders(vars: NodeJS.ProcessEnv): Partial<Record<string, string[]>> {
  const senders: Partial<Record<string, string[]>> = {};
  for (const [name, value] of Object.entries(vars)) {
    const m = /^AUTOPILOT_([A-Z0-9]+)_MAIL_FROM$/.exec(name);
    if (m?.[1] && value) senders[m[1].toLowerCase()] = value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  }
  return senders;
}

function splitHostPort(value: string, name: string): [string, number] {
  const m = /^(.*):(\d+)$/.exec(value);
  if (!m) throw new Error(`${name} is not host:port: ${value}`);
  return [(m[1] as string).replace(/^\[(.*)\]$/, "$1"), Number(m[2])];
}
