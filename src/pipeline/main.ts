// Starts the pipeline MCP server on stdio.
// AUTOPILOT_STATE_DB sets the state database path (default: runs/state.db).
// AUTOPILOT_PROFILE sets Harsh's profile, read for its logistics and skills
//   (default: ../Resumes/profile/personal_profile.yml).
// AUTOPILOT_SEARCH sets the search config (default: search.yml).
// AUTOPILOT_TRACKER sets Harsh's application tracker, read-only
//   (default: ../Resumes/applications/tracker.yml).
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
// AUTOPILOT_RESUMES sets the Resumes repository, whose cv/ scripts tailoring runs and
//   whose applications/ and library/provisional.yml it writes (default: ../Resumes).
// AUTOPILOT_CV_TIMEOUT_MS sets how long one cv command may run (default: 300000).
// AUTOPILOT_LISA_API sets LISA's OpenAI-compatible base URL (for example
//   https://chat-1.ki-awz.iisys.de/api) and turns on the LISA controller and proxy;
//   AUTOPILOT_LISA_KEY is the key the proxy adds to every call. AUTOPILOT_LISA_PROXY sets
//   where the proxy listens, host:port (default 127.0.0.1:4100); the agent harness uses it
//   as its model provider. AUTOPILOT_LISA_MODEL and AUTOPILOT_LISA_VISION_MODEL name the
//   models (default lisa-pro and lisa-vision). AUTOPILOT_SUMMARY_DIR sets where a run
//   stopped by a LISA outage writes its summary (default: runs/summaries).
//   AUTOPILOT_LISA_TIME_SCALE runs the controller's clock faster, for tests (default 1).
// AUTOPILOT_NOW fixes the clock to an ISO timestamp, for tests and replays.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { apisFromEnv, clockFromEnv } from "../discovery/adapters.ts";
import { defaultDiscoveryConfig } from "../discovery/discover.ts";
import { lisaFromEnv } from "../lisa/run.ts";
import { defaultTailoringConfig } from "../tailoring/tailor.ts";
import { createPipelineServer } from "./server.ts";
import { RunStore } from "./store.ts";

const env = process.env;
const now = clockFromEnv(env);

const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
const profilePath = env["AUTOPILOT_PROFILE"] ?? defaultDiscoveryConfig.profilePath;
const timeout = Number(env["AUTOPILOT_CV_TIMEOUT_MS"]);
const lisa = await lisaFromEnv(env, store);
const server = createPipelineServer(store, {
  profilePath,
  searchPath: env["AUTOPILOT_SEARCH"] ?? defaultDiscoveryConfig.searchPath,
  trackerPath: env["AUTOPILOT_TRACKER"] ?? defaultDiscoveryConfig.trackerPath,
  seedsDir: env["AUTOPILOT_REGISTRY_SEEDS"] ?? defaultDiscoveryConfig.seedsDir,
  companiesPath: env["AUTOPILOT_COMPANIES"] ?? defaultDiscoveryConfig.companiesPath,
  collectedPath: env["AUTOPILOT_COLLECTED"] ?? defaultDiscoveryConfig.collectedPath,
  apis: apisFromEnv(env),
  now,
}, {
  ...defaultTailoringConfig,
  resumesDir: env["AUTOPILOT_RESUMES"] ?? defaultTailoringConfig.resumesDir,
  profilePath,
  ...(Number.isFinite(timeout) && timeout > 0 ? { timeoutMs: timeout } : {}),
}, lisa);

const shutdown = async (): Promise<void> => {
  await server.close();
  await lisa?.proxy.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await server.connect(new StdioServerTransport());
