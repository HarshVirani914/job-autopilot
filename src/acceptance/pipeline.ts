// The pipeline's entry point in the acceptance run (scripts/autopilot.sh acceptance,
// issues #73 and #110): writes the acceptance configs (src/acceptance/config.ts) into
// AUTOPILOT_ACCEPTANCE_DIR (default runs/acceptance/config), points AUTOPILOT_SEARCH,
// AUTOPILOT_PIPELINE and AUTOPILOT_COMPANIES at them, and starts the pipeline server
// (src/pipeline/main.ts) as usual. The inputs are fixed ones from this repository (the
// frozen src/acceptance/fixtures/search.yml and examples/user-data/pipeline.yml); the
// user's own search.yml and pipeline.yml are never read.

import { writeAcceptanceConfigs } from "./config.ts";

const env = process.env;
const dir = env["AUTOPILOT_ACCEPTANCE_DIR"] ?? "runs/acceptance/config";
const paths = writeAcceptanceConfigs(dir, {
  search: new URL("./fixtures/search.yml", import.meta.url).pathname,
  pipeline: new URL("../../examples/user-data/pipeline.yml", import.meta.url).pathname,
});
env["AUTOPILOT_SEARCH"] = paths.search;
env["AUTOPILOT_PIPELINE"] = paths.pipeline;
env["AUTOPILOT_COMPANIES"] = paths.companies;
console.error(`acceptance: configs written to ${dir}; the pipeline reads only the mock site's boards`);

await import("../pipeline/main.ts");
