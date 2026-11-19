// The pipeline container's entrypoint in the acceptance stack (compose.acceptance.yaml,
// issue #73): writes the acceptance configs (src/acceptance/config.ts) from the image's
// search.yml and pipeline.yml into AUTOPILOT_ACCEPTANCE_DIR (default
// /data/state/acceptance, the acceptance stack's own state volume), points
// AUTOPILOT_SEARCH, AUTOPILOT_PIPELINE and AUTOPILOT_COMPANIES at them, and starts the
// pipeline server (src/pipeline/main.ts) as usual.

import { writeAcceptanceConfigs } from "./config.ts";

const env = process.env;
const dir = env["AUTOPILOT_ACCEPTANCE_DIR"] ?? "/data/state/acceptance";
const paths = writeAcceptanceConfigs(dir, {
  search: env["AUTOPILOT_SEARCH"] ?? "search.yml",
  pipeline: env["AUTOPILOT_PIPELINE"] ?? "pipeline.yml",
});
env["AUTOPILOT_SEARCH"] = paths.search;
env["AUTOPILOT_PIPELINE"] = paths.pipeline;
env["AUTOPILOT_COMPANIES"] = paths.companies;
console.error(`acceptance: configs written to ${dir}; the pipeline reads only the mock site's boards`);

await import("../pipeline/main.ts");
