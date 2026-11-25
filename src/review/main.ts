// Starts the review UI (issue #24), a process of its own next to the pipeline server
// (scripts/autopilot.sh up), reading the same state database.
//
// AUTOPILOT_STATE_DB sets the state database (default runs/state.db).
// AUTOPILOT_REVIEW_LISTEN sets where it listens, host:port (default 127.0.0.1:6090);
//   port 0 picks a free one. It prints `review UI listening on <url>` once it listens.
// AUTOPILOT_REVIEW_HOSTS lists further host names it answers to, comma-separated.
// AUTOPILOT_REVIEW_STATIC sets the built web app (default web/dist next to src/).
// AUTOPILOT_BROWSER_UPSTREAM sets Playwright MCP's origin, for finding a flagged job's
//   tab; without it Resolve cannot check the tab.
// AUTOPILOT_NOVNC_URL is a remote view of the browser, when there is one (default: none; Chrome runs on the Mac).
// AUTOPILOT_PROOF is where flag screenshots are saved (default runs/proof).
// The morning review (#25): AUTOPILOT_SUMMARY_DIR is where every run's summary is written
//   when it ends (a Stop here included; default runs/summaries). AUTOPILOT_DATA is the
//   user data directory (src/config/data-dir.ts) whose cv/provisional.mjs approves and
//   rejects provisional items (default user; AUTOPILOT_RESUMES overrides it);
//   AUTOPILOT_TRACKER its tracker file, read for the history
//   (default $AUTOPILOT_DATA/applications/tracker.yml); AUTOPILOT_ANSWERS the answers.yml that
//   answers to flagged questions are saved into (default $AUTOPILOT_DATA/answers.yml).
// Apply now (#102): AUTOPILOT_HERMES_COMMAND (default hermes) is started detached with the
//   Hermes profile AUTOPILOT_HERMES_PROFILE (default job-autopilot); its pid and log go to
//   AUTOPILOT_SERVICES_DIR (default runs/services) as AUTOPILOT_HERMES_NAME.pid and .log
//   (default hermes), where scripts/autopilot.sh status and down find them.
// AUTOPILOT_AUTO_APPLY=1 (#104, set by the launcher) starts Hermes by itself, as Apply now
//   does, whenever a job the user handed back waits and no agent will take it; checked every
//   AUTOPILOT_AUTO_APPLY_MS (default 15000). AUTOPILOT_IDLE_MINUTES (default 10): how long
//   a running run in phase applying must show no movement before it counts as having no agent.
// AUTOPILOT_BANNER_POLL_MS: how often a tab the user holds is checked for the banner's
//   Continue button (default 2000).
// The dashboard's control centre (v2): AUTOPILOT_SEARCH (default search.yml) and the data
//   directory's pipeline.yml are what Settings reads and saves; AUTOPILOT_ENV_FILE (default
//   autopilot.env in the repository) is read for the mail and model shown there. The daily
//   schedule is written by AUTOPILOT_LAUNCHER (default scripts/autopilot.sh) into
//   AUTOPILOT_LAUNCH_AGENTS (default ~/Library/LaunchAgents).
// The agent a start from here runs in (v2): AUTOPILOT_AGENT in autopilot.env or the
//   environment, hermes (default), claude, gemini or codex, with AUTOPILOT_AGENT_COMMAND for a
//   command other than the usual one; Settings changes it. An agent other than Hermes reaches
//   the stack at AUTOPILOT_PIPELINE_MCP_URL with the token in AUTOPILOT_PIPELINE_TOKEN_FILE and at
//   PLAYWRIGHT_MCP_URL (the launcher sets all three).
// AUTOPILOT_NOW fixes the clock to an ISO timestamp, for tests and replays.

import { spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { clockFromEnv } from "../discovery/adapters.ts";
import { RunStore } from "../pipeline/store.ts";
import { dataPaths } from "../config/data-dir.ts";
import { watchContinue } from "./handoff.ts";
import { defaultChatLinks } from "./notify.ts";
import { createReviewServer } from "./server.ts";
import { keychainVaultKey } from "./vault-view.ts";
import { IDLE_MS, watchAutoApply, type ApplyNowConfig } from "./apply-now.ts";
import { chosenAgent, onPath } from "./control.ts";
import { DashboardChat } from "./chat.ts";
import { keyStoreFromEnv } from "./keys.ts";
import { defaultSummaryDir, summariseRunEnds } from "./summary.ts";
import { PlaywrightTabs } from "./tabs.ts";

const env = process.env;
const now = clockFromEnv(env);
const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
summariseRunEnds(store, env["AUTOPILOT_SUMMARY_DIR"] ?? defaultSummaryDir, now);
const data = dataPaths(env);
const dataDir = data.dataDir;
const upstream = env["AUTOPILOT_BROWSER_UPSTREAM"];
const tabs = upstream ? new PlaywrightTabs(upstream) : null;
const listen = env["AUTOPILOT_REVIEW_LISTEN"] ?? "127.0.0.1:6090";
const m = /^(.*):(\d+)$/.exec(listen);
if (!m) throw new Error(`AUTOPILOT_REVIEW_LISTEN is not host:port: ${listen}`);
const host = (m[1] as string).replace(/^\[(.*)\]$/, "$1");

if (tabs) watchContinue(store, tabs, Number(env["AUTOPILOT_BANNER_POLL_MS"] ?? 2000));

const envFilePath = env["AUTOPILOT_ENV_FILE"] ?? new URL("../../autopilot.env", import.meta.url).pathname;
// The pipeline's token, for an agent other than Hermes: read from AUTOPILOT_PIPELINE_TOKEN_FILE
// (the launcher's 0600 file) when such an agent starts, or given directly (tests); never
// passed on to children in the environment.
const directToken = env["AUTOPILOT_PIPELINE_TOKEN"] ?? "";
delete env["AUTOPILOT_PIPELINE_TOKEN"];
const pipelineToken = (): string => {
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
  profile: env["AUTOPILOT_HERMES_PROFILE"] || "job-autopilot",
  servicesDir: env["AUTOPILOT_SERVICES_DIR"] || "runs/services",
  name: env["AUTOPILOT_HERMES_NAME"] || "hermes",
  cwd: process.cwd(),
  // Read at each start: Settings writes AUTOPILOT_AGENT into autopilot.env.
  agent: () => chosenAgent(envFilePath, env),
  connection: () => {
    const pipelineUrl = env["AUTOPILOT_PIPELINE_MCP_URL"];
    const browserUrl = env["PLAYWRIGHT_MCP_URL"];
    const token = pipelineUrl && browserUrl ? pipelineToken() : "";
    return pipelineUrl && browserUrl && token ? { pipelineUrl, browserUrl, token } : null;
  },
};
// The dashboard chat: the agents on this Mac through the same adapters, or a model with an
// API key (keys in the Keychain, or AUTOPILOT_KEYS_DIR in tests), or LISA through the proxy.
const lisaProxy = env["AUTOPILOT_LISA_PROXY"];
const chat = new DashboardChat({
  servicesDir: applyNowConfig.servicesDir,
  repo: process.cwd(),
  hermesProfile: applyNowConfig.profile,
  command: (kind) => {
    const chosen = chosenAgent(envFilePath, env);
    if (kind === "hermes") return chosen.kind === "hermes" && chosen.command ? chosen.command : applyNowConfig.command;
    return chosen.kind === kind ? chosen.command : "";
  },
  chosen: () => chosenAgent(envFilePath, env).kind,
  connection: () => applyNowConfig.connection?.() ?? null,
  keys: keyStoreFromEnv(env),
  lisa: {
    url: lisaProxy ? `http://${lisaProxy}/v1` : null,
    models: (env["AUTOPILOT_LISA_MODELS"] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
  },
  path: env["PATH"],
  onPath,
});
const idleMs = env["AUTOPILOT_IDLE_MINUTES"] ? Number(env["AUTOPILOT_IDLE_MINUTES"]) * 60_000 : IDLE_MS;
if (env["AUTOPILOT_AUTO_APPLY"] === "1") {
  watchAutoApply(store, applyNowConfig, Number(env["AUTOPILOT_AUTO_APPLY_MS"] ?? 15_000), { now, idleMs });
}

const server = createReviewServer({
  store,
  tabs,
  applyNow: applyNowConfig,
  chat,
  idleMs,
  novncUrl: env["AUTOPILOT_NOVNC_URL"] ?? defaultChatLinks.novnc,
  proofDir: env["AUTOPILOT_PROOF"] ?? "runs/proof",
  staticDir: env["AUTOPILOT_REVIEW_STATIC"] ?? new URL("../../web/dist", import.meta.url).pathname,
  now,
  morning: {
    dataDir,
    trackerPath: data.trackerPath,
    answersPath: data.answersPath,
  },
  control: {
    searchPath: env["AUTOPILOT_SEARCH"] ?? "search.yml",
    pipelinePath: data.pipelinePath,
    envFile: envFilePath,
    env,
    launchAgents: env["AUTOPILOT_LAUNCH_AGENTS"] ?? join(homedir(), "Library", "LaunchAgents"),
    launcher: (args) => launch(env["AUTOPILOT_LAUNCHER"] ?? new URL("../../scripts/autopilot.sh", import.meta.url).pathname, args),
  },
  hosts: (env["AUTOPILOT_REVIEW_HOSTS"] ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  // The vault key is read from the Keychain each time the user opens the Vault page
  // (AUTOPILOT_VAULT_KEYCHAIN=1, the launcher), or given directly (tests); never kept.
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

/** Runs the launcher with bash and waits: the schedule's launchd job is written there, once. */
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
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
