// Command line of the acceptance checker, run by `scripts/otium.sh acceptance-check`.
// Gathers the mock site, state, dashboard and morning record, prints one line per
// criterion and exits 1 when any fails. Owns no criteria itself.
// Options and defaults: see docs/reference.md.

import { copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";

import { DEFAULT_PIPELINE_CONFIG, loadPipelineConfig } from "../pacing/config.ts";
import { checkAcceptance, formatTable, readSite } from "./check.ts";
import { readPipeline } from "./core-state.ts";
import { mergeResult, readResult, resultFileName, writeResult } from "./result.ts";
import { checkDashboard, readDashboard } from "./check-dashboard.ts";
import { checkMorningAct } from "./check-morning.ts";
import { checkNight } from "./check-night.ts";
import { checkScenario } from "./check-scenario.ts";

const { values } = parseArgs({
  options: { site: { type: "string" }, data: { type: "string" }, pipeline: { type: "string" }, review: { type: "string" }, stage: { type: "string" }, morning: { type: "string" },
    result: { type: "string" }, agent: { type: "string" }, "agent-version": { type: "string" }, model: { type: "string" }, effort: { type: "string" }, commit: { type: "string" }, started: { type: "string" },
    "keep-dir": { type: "string" }, answer: { type: "string" },
  },
});
const site = values.site ?? process.env["MOCK_SITE_URL"] ?? "http://127.0.0.1:4319";
const data = values.data ?? process.env["AUTOPILOT_DATA"] ?? "runs/acceptance/data";
const pipelinePath = values.pipeline ?? "runs/acceptance/config/pipeline.yml";
const config = existsSync(pipelinePath) ? loadPipelineConfig(pipelinePath) : DEFAULT_PIPELINE_CONFIG;

const stage = values.stage === "morning" ? "morning" : "night";
const pipeline = readPipeline(data);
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
