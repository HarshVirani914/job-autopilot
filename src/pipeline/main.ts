// Starts the pipeline MCP server on stdio.
// AUTOPILOT_STATE_DB sets the state database path (default: runs/state.db).
// AUTOPILOT_PROFILE sets Harsh's profile, read for its logistics and skills
//   (default: ../Resumes/profile/personal_profile.yml).
// AUTOPILOT_SEARCH sets the search config (default: search.yml).
// AUTOPILOT_TRACKER sets Harsh's application tracker, read-only
//   (default: ../Resumes/applications/tracker.yml).
// AUTOPILOT_GREENHOUSE_API sets the Greenhouse board API base URL (tests point it at fixtures).
// AUTOPILOT_NOW fixes the clock to an ISO timestamp, for tests and replays.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { defaultDiscoveryConfig } from "../discovery/discover.ts";
import { createPipelineServer } from "./server.ts";
import { RunStore } from "./store.ts";

const env = process.env;
const fixedNow = env["AUTOPILOT_NOW"];
if (fixedNow !== undefined && Number.isNaN(Date.parse(fixedNow))) {
  throw new Error(`AUTOPILOT_NOW is not an ISO timestamp: ${fixedNow}`);
}
const now = fixedNow === undefined ? () => new Date() : () => new Date(fixedNow);

const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
const server = createPipelineServer(store, {
  profilePath: env["AUTOPILOT_PROFILE"] ?? defaultDiscoveryConfig.profilePath,
  searchPath: env["AUTOPILOT_SEARCH"] ?? defaultDiscoveryConfig.searchPath,
  trackerPath: env["AUTOPILOT_TRACKER"] ?? defaultDiscoveryConfig.trackerPath,
  greenhouseApi: env["AUTOPILOT_GREENHOUSE_API"] ?? defaultDiscoveryConfig.greenhouseApi,
  now,
});

const shutdown = async (): Promise<void> => {
  await server.close();
  store.close();
  process.exit(0);
};
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

await server.connect(new StdioServerTransport());
