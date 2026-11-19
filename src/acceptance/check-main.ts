// The acceptance checker's command line (issue #73), run by
// `scripts/autopilot.sh acceptance-check` inside the acceptance stack's review container,
// which reaches the mock site and holds the state volume:
//   node src/acceptance/check-main.ts [--site URL] [--state PATH] [--pipeline PATH]
// --site    the mock site (default MOCK_SITE_URL, else http://mock-site:8080)
// --state   the pipeline's state database (default AUTOPILOT_STATE_DB, else runs/state.db)
// --pipeline the acceptance pipeline.yml, for the LinkedIn cap (default
//           /data/state/acceptance/pipeline.yml; the spec's cap when it is missing)
// Prints one line per criterion; exits 1 when any fails.

import { existsSync } from "node:fs";
import { parseArgs } from "node:util";

import { DEFAULT_PIPELINE_CONFIG, loadPipelineConfig } from "../pacing/config.ts";
import { checkAcceptance, formatTable, readPipeline, readSite } from "./check.ts";

const { values } = parseArgs({
  options: { site: { type: "string" }, state: { type: "string" }, pipeline: { type: "string" } },
});
const site = values.site ?? process.env["MOCK_SITE_URL"] ?? "http://mock-site:8080";
const state = values.state ?? process.env["AUTOPILOT_STATE_DB"] ?? "runs/state.db";
const pipelinePath = values.pipeline ?? "/data/state/acceptance/pipeline.yml";
const config = existsSync(pipelinePath) ? loadPipelineConfig(pipelinePath) : DEFAULT_PIPELINE_CONFIG;

const criteria = checkAcceptance(await readSite(site), readPipeline(state), { linkedinCap: config.caps.linkedin.apply ?? Infinity });
console.log(formatTable(criteria));
const failed = criteria.filter((c) => c.status === "fail").length;
console.log(failed === 0 ? "\nAcceptance: pass" : `\nAcceptance: ${failed} criterion/criteria failed`);
process.exit(failed === 0 ? 0 : 1);
