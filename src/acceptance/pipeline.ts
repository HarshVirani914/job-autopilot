// The pipeline's entry point in the acceptance run (scripts/autopilot.sh acceptance,
// issue #73): writes the acceptance configs (src/acceptance/config.ts) from the
// repository's search.yml and pipeline.yml into AUTOPILOT_ACCEPTANCE_DIR (default
// runs/acceptance/config), points
// AUTOPILOT_SEARCH, AUTOPILOT_PIPELINE and AUTOPILOT_COMPANIES at them, and starts the
// pipeline server (src/pipeline/main.ts) as usual.

import { dataPaths } from "../config/data-dir.ts";
import { writeAcceptanceConfigs } from "./config.ts";

const env = process.env;
const dir = env["AUTOPILOT_ACCEPTANCE_DIR"] ?? "runs/acceptance/config";
const paths = writeAcceptanceConfigs(dir, {
  search: env["AUTOPILOT_SEARCH"] ?? "search.yml",
  pipeline: dataPaths(env).pipelinePath,
});
env["AUTOPILOT_SEARCH"] = paths.search;
env["AUTOPILOT_PIPELINE"] = paths.pipeline;
env["AUTOPILOT_COMPANIES"] = paths.companies;
console.error(`acceptance: configs written to ${dir}; the pipeline reads only the mock site's boards`);

await import("../pipeline/main.ts");
