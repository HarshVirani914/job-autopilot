// The pipeline's entry point in the acceptance run (scripts/otium.sh acceptance): writes the
// acceptance configs (config.ts), points the pipeline's config settings at them and starts
// the pipeline server (src/pipeline/main.ts) as usual. The user's own search.yml and
// pipeline.yml are never read. Settings: see docs/reference.md.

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
