// Starts the pipeline MCP server on stdio.
// AUTOPILOT_STATE_DB sets the state database path (default: runs/state.db).
// AUTOPILOT_PROFILE sets Harsh's profile, read for its logistics and skills
//   (default: ../Resumes/profile/personal_profile.yml).
// AUTOPILOT_SEARCH sets the search config (default: search.yml).
// AUTOPILOT_TRACKER sets Harsh's application tracker, read-only
//   (default: ../Resumes/applications/tracker.yml).
// AUTOPILOT_GREENHOUSE_API, AUTOPILOT_LEVER_API (both Lever regions), AUTOPILOT_ASHBY_API,
//   AUTOPILOT_SMARTRECRUITERS_API and AUTOPILOT_WORKDAY_API (in place of each tenant's
//   own origin) set the source API base URLs (tests point them at fixtures).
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

const apis = defaultDiscoveryConfig.apis;
const store = new RunStore(env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
const server = createPipelineServer(store, {
  profilePath: env["AUTOPILOT_PROFILE"] ?? defaultDiscoveryConfig.profilePath,
  searchPath: env["AUTOPILOT_SEARCH"] ?? defaultDiscoveryConfig.searchPath,
  trackerPath: env["AUTOPILOT_TRACKER"] ?? defaultDiscoveryConfig.trackerPath,
  apis: {
    greenhouse: env["AUTOPILOT_GREENHOUSE_API"] ?? apis.greenhouse,
    lever: env["AUTOPILOT_LEVER_API"] ? { us: env["AUTOPILOT_LEVER_API"], eu: env["AUTOPILOT_LEVER_API"] } : apis.lever,
    ashby: env["AUTOPILOT_ASHBY_API"] ?? apis.ashby,
    smartrecruiters: env["AUTOPILOT_SMARTRECRUITERS_API"] ?? apis.smartrecruiters,
    workday: env["AUTOPILOT_WORKDAY_API"] ?? apis.workday,
  },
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
