// Starts the review UI: a process of its own next to the pipeline server (scripts/otium.sh up),
// reading the same state database. This file only reads the settings and wires the parts
// together; the server, the loop and the watches live in their own modules.
// Settings: see docs/reference.md.

import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { clockFromEnv } from "../discovery/adapters.ts";
import { RunStore } from "../pipeline/store.ts";
import { dataPaths } from "../config/data-dir.ts";
import { openCore } from "../core/core.ts";
import { fillEnv, openSettings } from "../settings/open.ts";
import { watchContinue } from "./handoff.ts";
import { defaultChatLinks } from "./notify.ts";
import { createReviewServer } from "./server.ts";
import { keychainSecret, keychainVaultKey } from "./vault-view.ts";
import { IDLE_MS, watchAutoApply, type ApplyNowConfig } from "./apply-now.ts";
import { tickLoop } from "./loop.ts";
import { chosenAgent } from "./control-config.ts";
import { defaultSummaryDir, summariseRunEnds } from "./summary.ts";
import { PlaywrightTabs } from "./tabs.ts";
import { errorMessage } from "../util/error.ts";

const env = process.env;
const now = clockFromEnv(env);
const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
summariseRunEnds(store, env["AUTOPILOT_SUMMARY_DIR"] ?? defaultSummaryDir, now);
const data = dataPaths(env);
const settings = openSettings(env);
fillEnv(settings, env);
const dataDir = data.dataDir;
const upstream = env["AUTOPILOT_BROWSER_UPSTREAM"];
const tabs = upstream ? new PlaywrightTabs(upstream) : null;
const listen = env["AUTOPILOT_REVIEW_LISTEN"] ?? "127.0.0.1:6090";
const m = /^(.*):(\d+)$/.exec(listen);
if (!m) throw new Error(`AUTOPILOT_REVIEW_LISTEN is not host:port: ${listen}`);
const host = (m[1] as string).replace(/^\[(.*)\]$/, "$1");

if (tabs) watchContinue(store, tabs, Number(env["AUTOPILOT_BANNER_POLL_MS"] ?? 2000));

// The pipeline's token, for an agent other than Hermes: read from the Keychain when such an agent
// starts (the acceptance stack's constant one from a file), or given directly (tests). Deleted from
// the environment so children never inherit it.
const directToken = env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
delete env["AUTOPILOT_PIPELINE_TOKEN"];
const pipelineToken = (): string => {
  if (env["AUTOPILOT_PIPELINE_TOKEN_KEYCHAIN"] === "1") return keychainSecret("otium.pipeline-token") ?? "";
  const file = env["AUTOPILOT_PIPELINE_TOKEN_FILE"];
  if (!file) return directToken;
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    return "";
  }
};
const applyNowConfig: ApplyNowConfig = {
  command: env["AUTOPILOT_HERMES_COMMAND"] || "hermes",
  profile: env["AUTOPILOT_HERMES_PROFILE"] || "otium",
  servicesDir: env["AUTOPILOT_SERVICES_DIR"] || "runs/services",
  name: env["AUTOPILOT_HERMES_NAME"] || "hermes",
  cwd: process.cwd(),
  // A run started from the dashboard reads the newest collected set first (not on the acceptance stack).
  ...(env["AUTOPILOT_REFRESH_COLLECTION"] === "1" ? { refreshWith: env["AUTOPILOT_LAUNCHER"] ?? new URL("../../scripts/otium.sh", import.meta.url).pathname } : {}),
  // Read at each start: Settings saves the agent in the settings store.
  agent: () => chosenAgent(settings, env),
  connection: () => {
    const pipelineUrl = env["AUTOPILOT_PIPELINE_MCP_URL"];
    const browserUrl = env["PLAYWRIGHT_MCP_URL"];
    const token = pipelineUrl && browserUrl ? pipelineToken() : "";
    return pipelineUrl && browserUrl && token ? { pipelineUrl, browserUrl, token } : null;
  },
};
const idleMs = env["AUTOPILOT_IDLE_MINUTES"] ? Number(env["AUTOPILOT_IDLE_MINUTES"]) * 60_000 : IDLE_MS;
if (env["AUTOPILOT_AUTO_APPLY"] === "1") {
  watchAutoApply(store, applyNowConfig, Number(env["AUTOPILOT_AUTO_APPLY_MS"] ?? 15_000), { now, idleMs });
}

// Keep going: a look at the loop every minute; it does nothing while the loop is off.
if (env["AUTOPILOT_LOOP"] !== "0") {
  const look = (): void => {
    try {
      tickLoop({ store, apply: applyNowConfig, dir: applyNowConfig.servicesDir, now });
    } catch (error) {
      process.stderr.write(`keep going: ${errorMessage(error)}\n`);
    }
  };
  setInterval(look, Number(env["AUTOPILOT_LOOP_MS"] ?? 60_000)).unref();
}

const core = openCore(dataDir, now, {
  stateDb: env["AUTOPILOT_STATE_DB"] ?? "runs/state.db",
  env: { ...env, AUTOPILOT_PIPELINE_TOKEN: directToken },
  boardSessions: env["AUTOPILOT_BOARD_SESSIONS"],
});
const server = createReviewServer({
  store,
  core,
  tabs,
  applyNow: applyNowConfig,
  idleMs,
  novncUrl: env["AUTOPILOT_NOVNC_URL"] ?? defaultChatLinks.novnc,
  proofDir: env["AUTOPILOT_PROOF"] ?? "runs/proof",
  staticDir: env["AUTOPILOT_REVIEW_STATIC"] ?? new URL("../../web/dist", import.meta.url).pathname,
  now,
  morning: {
    dataDir,
    answersPath: data.answersPath,
  },
  control: {
    settings,
    env,
    launchAgents: env["AUTOPILOT_LAUNCH_AGENTS"] ?? join(homedir(), "Library", "LaunchAgents"),
    launcher: (args) => launch(env["AUTOPILOT_LAUNCHER"] ?? new URL("../../scripts/otium.sh", import.meta.url).pathname, args),
  },
  hosts: (env["AUTOPILOT_REVIEW_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  // The vault key is read from the Keychain each time the user opens the Vault page, or given directly (tests); never kept.
  vault: {
    path: env["AUTOPILOT_VAULT"] ?? "runs/vault.age",
    key: () => env["AUTOPILOT_VAULT_KEY"] || (env["AUTOPILOT_VAULT_KEYCHAIN"] === "1" ? keychainVaultKey() : null),
  },
});
await new Promise<void>((resolve, reject) => {
  server.once("error", reject);
  server.listen(Number(m[2]), host, () => resolve());
});
const address = server.address() as AddressInfo;
process.stdout.write(`review UI listening on http://${host.includes(":") ? `[${host}]` : host}:${address.port}/\n`);

/** Runs the launcher with bash and waits; the schedule's launchd job is written by the launcher, not here. */
function launch(script: string, args: string[]): Promise<{ status: number; output: string }> {
  return new Promise((resolve) => {
    const child = spawn("bash", [script, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (c: Buffer) => (output += c.toString("utf8")));
    child.stderr.on("data", (c: Buffer) => (output += c.toString("utf8")));
    child.on("error", (error) => resolve({ status: 1, output: error.message }));
    child.on("close", (code) => resolve({ status: code ?? 1, output }));
  });
}

const shutdown = async (): Promise<void> => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await tabs?.close();
  store.close();
  core.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
