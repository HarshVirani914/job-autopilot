// The acceptance checker's command line (issue #73), run by
// `scripts/autopilot.sh acceptance-check` against the acceptance processes' mock site and
// state:
//   node src/acceptance/check-main.ts [--site URL] [--state PATH] [--pipeline PATH]
// --site    the mock site (default MOCK_SITE_URL, else http://127.0.0.1:4319)
// --state   the pipeline's state database (default AUTOPILOT_STATE_DB, else runs/state.db)
// --pipeline the acceptance pipeline.yml, for the LinkedIn cap (default
//           runs/acceptance/config/pipeline.yml; the spec's cap when it is missing)
// --review  the review UI (default http://127.0.0.1:6091), for the dashboard criterion
// --stage   night (default), or morning: after `morning.ts` acted and the agent resumed
// --morning what morning.ts wrote (default runs/acceptance/morning.json), for the morning stage
// --result  where to write the result record (result.ts); the stage's criteria are merged into it
// --agent --agent-version --model --effort --commit --started   what the record says ran it
// --keep-dir  a folder the record is also copied to, named by date, agent and model, with
//             the agent's final answer (--answer FILE) beside it
// Prints one line per criterion; exits 1 when any fails.

import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DEFAULT_PIPELINE_CONFIG, loadPipelineConfig } from "../pacing/config.ts";
import { checkAcceptance, formatTable, readPipeline, readSite } from "./check.ts";
import { mergeResult, readResult, resultFileName, writeResult } from "./result.ts";
import { checkDashboard, readDashboard } from "./check-dashboard.ts";
import { checkMorningAct } from "./check-morning.ts";
import { checkNight } from "./check-night.ts";
import { checkScenario } from "./check-scenario.ts";

const { values } = parseArgs({
  options: { site: { type: "string" }, state: { type: "string" }, pipeline: { type: "string" }, review: { type: "string" }, stage: { type: "string" }, morning: { type: "string" },
    result: { type: "string" }, agent: { type: "string" }, "agent-version": { type: "string" }, model: { type: "string" }, effort: { type: "string" }, commit: { type: "string" }, started: { type: "string" },
    "keep-dir": { type: "string" }, answer: { type: "string" },
  },
});
const site = values.site ?? process.env["MOCK_SITE_URL"] ?? "http://127.0.0.1:4319";
const state = values.state ?? process.env["AUTOPILOT_STATE_DB"] ?? "runs/state.db";
const pipelinePath = values.pipeline ?? "runs/acceptance/config/pipeline.yml";
const config = existsSync(pipelinePath) ? loadPipelineConfig(pipelinePath) : DEFAULT_PIPELINE_CONFIG;

const stage = values.stage === "morning" ? "morning" : "night";
const pipeline = readPipeline(state);
const criteria = [
  ...checkAcceptance(await readSite(site), pipeline, { linkedinCap: config.caps.linkedin.apply ?? Infinity, stage }),
  ...checkScenario(pipeline, stage),
  ...checkNight(pipeline),
  ...checkDashboard(pipeline, await readDashboard(values.review ?? "http://127.0.0.1:6091")),
];
if (stage === "morning") criteria.push(checkMorningAct(values.morning ?? "runs/acceptance/morning.json"));
console.log(formatTable(criteria));
if (values.result !== undefined) {
  const record = mergeResult(
    readResult(values.result),
    {
      agent: values.agent ?? "hermes",
      agentVersion: values["agent-version"] ?? null,
      model: values.model ?? null,
      effort: values.effort ?? null,
      commit: values.commit ?? null,
      startedAt: values.started ?? new Date().toISOString(),
    },
    { live: pipeline.run !== null && !pipeline.run.dryRun, usage: pipeline.usage ?? null },
    stage,
    criteria,
    new Date(),
  );
  writeResult(values.result, record);
  if (values["keep-dir"] !== undefined) {
    const kept = join(values["keep-dir"], resultFileName(record));
    writeResult(kept, record);
    if (values.answer !== undefined && existsSync(values.answer)) copyFileSync(values.answer, kept.replace(/\.json$/, ".answer.txt"));
  }
}
const failed = criteria.filter((c) => c.status === "fail").length;
console.log(failed === 0 ? "\nAcceptance: pass" : `\nAcceptance: ${failed} criterion/criteria failed`);
process.exit(failed === 0 ? 0 : 1);
