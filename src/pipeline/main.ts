// Starts the pipeline MCP server, on stdio or, as its own process, over Streamable HTTP.
// Reads the settings, builds the store and the shared services (model proxy, browser proxy,
// vault, mailbox, notifier) and hands them to createPipelineServer. Owns no pipeline logic.
// Settings: see docs/reference.md.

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
import { openCore, type Core, type ModelWatch } from "../core/core.ts";
import type { ModelController } from "../model-proxy/controller.ts";
import { coreMcpServer } from "../core/mcp.ts";
import { fillEnv, openSettings } from "../settings/open.ts";
import { applyOrigins, defaultApplyingConfig } from "../applying/apply.ts";
import { easyApplyHold } from "../applying/landing.ts";
import { defaultStagingConfig } from "../documents/staging.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { modelProxyFromEnv } from "../model-proxy/run.ts";
import { watchIdleDown } from "./activity.ts";
import { focusKeeperFromEnv } from "../accounts/focus.ts";
import { browserGuard } from "../review/handoff.ts";
import { watchAwake } from "./awake.ts";
import { announceCore } from "../review/core-notices.ts";
import { announceRunEnd, defaultChatLinks, notifierFromEnv } from "../review/notify.ts";
import { QuietNotifier } from "../review/quiet.ts";
import { dirname, join } from "node:path";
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
const settings = openSettings(env);
fillEnv(settings, env);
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
// Keeps the Mac awake until the run completes, whatever the hour.
// Every run that ends (finished or stopped, for any reason) leaves its summary file.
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
const pipelineConfig = settings;
const origins = applyOrigins(env);
const stagingDir = env["AUTOPILOT_STAGING"] ?? defaultStagingConfig.stagingDir;
// Opened further down, once what it is given exists; the browser's guard asks it at every call.
let core: Core | null = null;
const browser = upstream
  ? new BrowserProxy(
      upstream,
      () => vault.secrets(),
      notTheReviewUi(
        reviewPorts(env),
        noLocalFiles(stagingDir, boardGuard({ limits, configPath: pipelineConfig, origins, requirePermits: env["AUTOPILOT_BOARD_PERMITS"] !== "off", easyApply: () => easyApplyHold(store, stagingDir) ?? core?.easyApplyHold() ?? null })),
      ),
      browserGuard(store, () => core?.latestRun() ?? null),
      focusKeeperFromEnv(env),
    )
  : null;
if (browser) {
  const [host, port] = splitHostPort(env["AUTOPILOT_BROWSER_PROXY"] ?? "127.0.0.1:8932", "AUTOPILOT_BROWSER_PROXY");
  await browser.listen(port, host);
}
// Where the user is told about jobs that need them, queued jobs and run ends.
// Silent mode (pipeline.yml, notifications) holds back every notice; what it held is told once when it ends.
const quietNotifier = new QuietNotifier(notifierFromEnv(env), {
  configPath: pipelineConfig,
  heldPath: env["AUTOPILOT_QUIET_HELD"] ?? join(dirname(statePath), "quiet-held.jsonl"),
  now,
});
setInterval(() => quietNotifier.flush(), Number(env["AUTOPILOT_QUIET_FLUSH_MS"] ?? 30_000)).unref();
const chat = {
  notifier: quietNotifier,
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
  searchPath: settings,
  dataDir: data.dataDir,
  seedsDir: env["AUTOPILOT_REGISTRY_SEEDS"] ?? defaultDiscoveryConfig.seedsDir,
  companiesPath: settings,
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
}, env["AUTOPILOT_LOGS"] ?? defaultLogsDir, chat, processState, settings);

// The end of every run is announced once, from this process.
store.lifecycle.onRunEnd((run) => {
  const jobs = store.jobs.inRun(run.id);
  const count = (state: string): number => jobs.filter((j) => j.state === state).length;
  announceRunEnd(chat.notifier, chat.links, {
    dryRun: run.dryRun,
    applyOnly: run.applyOnly,
    status: run.status === "finished" ? "finished" : "stopped",
    stopReason: run.stopReason,
    counts: { submitted: count("submitted"), needsYou: count("needs-you"), queued: count("queued") },
  });
});

// A run that ends closes the tabs no job needs any more (the needs-you and applying ones
// stay), to keep Chrome's memory down.
if (upstream && env["AUTOPILOT_CLOSE_TABS"] !== "0") {
  store.lifecycle.onRunEnd(() => {
    const tabs = new PlaywrightTabs(upstream);
    void closeIdleTabs(store, tabs)
      .then((n) => n > 0 && console.error(`run end: closed ${n} tab(s) no job needs`))
      .catch((error: unknown) => console.error(`run end: tabs not closed: ${errorMessage(error)}`))
      .finally(() => void tabs.close());
  });
}

/** The model controller as the core watches it. */
function watched(controller: ModelController): ModelWatch {
  return { state: () => controller.state, error: () => controller.snapshot().outage?.lastError ?? null, check: () => controller.warmUp() };
}

let http: PipelineHttp | null = null;
// The core is served over HTTP only: its endpoint is a path of its own, which stdio has not.
core = listen
  ? openCore(data.dataDir, now, { stateDb: statePath, env: { ...env, AUTOPILOT_PIPELINE_TOKEN: pipelineToken }, boardSessions: env["AUTOPILOT_BOARD_SESSIONS"], collected: env["AUTOPILOT_COLLECTED"], browser: browser ?? undefined, vault, mail: { source: mail.source, senders: mailSenders(env) }, model: modelProxy ? watched(modelProxy.controller) : undefined, notify: announceCore(chat.notifier, chat.links) })
  : null;
// This server is the process that stays up, so the core's runs are worked on here.
if (env["AUTOPILOT_KEEP_AWAKE"] === "1") {
  watchAwake(() => [store.latestRun(), core?.latestRun()].some((run) => run?.status === "running"), Number(env["AUTOPILOT_KEEP_AWAKE_CHECK_MS"]) || undefined);
}
const stopOrchestrating = core?.orchestrate(Number(env["AUTOPILOT_CORE_TICK_MS"]) || 1000);
const stdio = listen ? null : makeServer();

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  await stdio?.close();
  await http?.close();
  await stopOrchestrating?.();
  core?.close();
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
  http = await servePipelineHttp({ host, port, token: pipelineToken, makeServer, makeCoreServer: () => coreMcpServer(core as Core) });
  console.error(`pipeline MCP listening on ${http.url}`);
} else {
  await stdio?.connect(new StdioServerTransport());
  // The client closed its end (Hermes or a test harness disconnecting): exit at once, as an
  // MCP stdio server should, instead of waiting to be killed.
  process.stdin.once("end", () => void shutdown());
}

/** The senders per application system, read from the AUTOPILOT_{SYSTEM}_MAIL_FROM variables. */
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