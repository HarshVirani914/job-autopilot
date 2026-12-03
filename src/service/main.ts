// Starts the Otium service, the process that stays up: the core with its orchestrator, its tools
// for agents over Streamable HTTP, the model proxy and the redacting browser proxy. It reads the
// settings, builds those shared parts and wires them together; it owns no pipeline logic.
// Settings: see docs/reference.md.

import { dirname, join } from "node:path";

import { BrowserProxy } from "../accounts/browser-proxy.ts";
import { focusKeeperFromEnv } from "../accounts/focus.ts";
import { mailSourceFromEnv } from "../accounts/mail.ts";
import { Vault } from "../accounts/vault.ts";
import { applyOrigins } from "../applying/runbook.ts";
import { boardGuard, noLocalFiles, notTheReviewUi } from "../boards/guard.ts";
import { dataPaths } from "../config/data-dir.ts";
import { MIN_TOKEN_LENGTH } from "../config/pipeline-token.ts";
import { openCore, type Core, type ModelWatch } from "../core/core.ts";
import { coreMcpServer } from "../core/mcp.ts";
import { clockFromEnv } from "../discovery/adapters.ts";
import type { ModelController } from "../model-proxy/controller.ts";
import { modelProxyFromEnv } from "../model-proxy/run.ts";
import { SiteLimits } from "../pacing/limits.ts";
import { announceCore } from "../review/core-notices.ts";
import { defaultChatLinks, notifierFromEnv } from "../review/notify.ts";
import { QuietNotifier } from "../review/quiet.ts";
import { fillEnv, openSettings } from "../settings/open.ts";
import { watchIdleDown } from "./activity.ts";
import { watchAwake } from "./awake.ts";
import { servePipelineHttp } from "./http.ts";

const env = process.env;
const now = clockFromEnv(env);

// Checked before anything listens: the HTTP endpoint never runs without its token.
const listen = env["AUTOPILOT_PIPELINE_LISTEN"] || "127.0.0.1:8930";
const pipelineToken = env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
delete env["AUTOPILOT_PIPELINE_TOKEN"];
if (pipelineToken.length < MIN_TOKEN_LENGTH) {
  console.error(`otium service: AUTOPILOT_PIPELINE_TOKEN is missing or shorter than ${MIN_TOKEN_LENGTH} characters; refusing to serve MCP without it`);
  process.exit(1);
}

const statePath = env["AUTOPILOT_STATE_DB"] ?? "runs/state.db";
const fixedRandom = env["AUTOPILOT_PACING_RANDOM"];
if (fixedRandom !== undefined && !(Number(fixedRandom) >= 0 && Number(fixedRandom) <= 1)) {
  throw new Error(`AUTOPILOT_PACING_RANDOM is not a number from 0 to 1: ${fixedRandom}`);
}
const limits = new SiteLimits(statePath, now, fixedRandom === undefined ? Math.random : () => Number(fixedRandom));
const data = dataPaths(env);
const settings = openSettings(env);
fillEnv(settings, env);
const modelProxy = await modelProxyFromEnv(env);
const vault = new Vault(env["AUTOPILOT_VAULT"] ?? "runs/vault.age", env["AUTOPILOT_VAULT_KEY"] || null, now);
const mail = mailSourceFromEnv(env);
delete env["AUTOPILOT_VAULT_KEY"];
const upstream = env["AUTOPILOT_BROWSER_UPSTREAM"];
const origins = applyOrigins(env);
const stagingDir = env["AUTOPILOT_STAGING"] || "runs/staging";

// Opened further down, once what it is given exists; the browser's guard asks it at every call.
let core: Core | null = null;

/** Why agents may not use the browser now, or null: a stopped run keeps its agent off the pages. */
function stopped(): string | null {
  const run = core?.latestRun();
  return run?.status === "stopped" ? `Run ${run.id} is stopped: do not use the browser.` : null;
}

const browser = upstream
  ? new BrowserProxy(
      upstream,
      () => vault.secrets(),
      notTheReviewUi(
        reviewPorts(env),
        noLocalFiles(stagingDir, boardGuard({ limits, configPath: settings, origins, requirePermits: env["AUTOPILOT_BOARD_PERMITS"] !== "off", easyApply: () => core?.easyApplyHold() ?? null })),
      ),
      stopped,
      focusKeeperFromEnv(env),
    )
  : null;
if (browser) {
  const [host, port] = splitHostPort(env["AUTOPILOT_BROWSER_PROXY"] ?? "127.0.0.1:8932", "AUTOPILOT_BROWSER_PROXY");
  await browser.listen(port, host);
}
// Silent mode holds back every notice; what it held is told once when it ends.
const notifier = new QuietNotifier(notifierFromEnv(env), {
  configPath: settings,
  heldPath: env["AUTOPILOT_QUIET_HELD"] ?? join(dirname(statePath), "quiet-held.jsonl"),
  now,
});
setInterval(() => notifier.flush(), Number(env["AUTOPILOT_QUIET_FLUSH_MS"] ?? 30_000)).unref();
const links = {
  novnc: env["AUTOPILOT_NOVNC_URL"] ?? defaultChatLinks.novnc,
  review: env["AUTOPILOT_REVIEW_URL"] ?? defaultChatLinks.review,
};

core = openCore(data.dataDir, now, {
  stateDb: statePath,
  env: { ...env, AUTOPILOT_PIPELINE_TOKEN: pipelineToken },
  boardSessions: env["AUTOPILOT_BOARD_SESSIONS"],
  collected: env["AUTOPILOT_COLLECTED"],
  browser: browser ?? undefined,
  vault,
  mail: { source: mail.source, senders: mailSenders(env) },
  model: modelProxy ? watched(modelProxy.controller) : undefined,
  notify: announceCore(notifier, links),
});
const running = (): boolean => core?.latestRun()?.status === "running";
const idleDown = env["AUTOPILOT_IDLE_DOWN_SECONDS"]
  ? Number(env["AUTOPILOT_IDLE_DOWN_SECONDS"]) * 1000
  : Number(env["AUTOPILOT_IDLE_DOWN_MINUTES"] || 0) * 60_000;
if (idleDown > 0 && env["AUTOPILOT_ACTIVITY_FILE"] && env["AUTOPILOT_IDLE_DOWN_COMMAND"]) {
  watchIdleDown({
    running,
    activityFile: env["AUTOPILOT_ACTIVITY_FILE"],
    idleMs: idleDown,
    hermesPidFiles: (env["AUTOPILOT_HERMES_PID_FILES"] ?? "").split(",").filter(Boolean),
    command: env["AUTOPILOT_IDLE_DOWN_COMMAND"],
    checkMs: Math.min(60_000, Math.max(200, idleDown / 4)),
  });
}
if (env["AUTOPILOT_KEEP_AWAKE"] === "1") watchAwake(running, Number(env["AUTOPILOT_KEEP_AWAKE_CHECK_MS"]) || undefined);
// This process is the one that stays up, so runs are worked on here.
const stopOrchestrating = core.orchestrate(Number(env["AUTOPILOT_CORE_TICK_MS"]) || 1000);

const [host, port] = splitHostPort(listen, "AUTOPILOT_PIPELINE_LISTEN");
const http = await servePipelineHttp({ host, port, token: pipelineToken, makeServer: () => coreMcpServer(core as Core) });
console.error(`pipeline MCP listening on ${http.url}`);

let shuttingDown = false;
const shutdown = async (): Promise<void> => {
  if (shuttingDown) return;
  shuttingDown = true;
  await http.close();
  await stopOrchestrating();
  core?.close();
  await modelProxy?.proxy.close();
  await browser?.close();
  limits.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

/** The dashboard's ports, which the agent's browser may not open: the one AUTOPILOT_REVIEW_URL names and, on demand, the port bound behind it. */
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

/** The model controller as the core watches it. */
function watched(controller: ModelController): ModelWatch {
  return { state: () => controller.state, error: () => controller.snapshot().outage?.lastError ?? null, check: () => controller.warmUp() };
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
