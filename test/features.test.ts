// The guard of issue #110, section 2: every feature section of the reference's pipeline part
// is covered by an acceptance criterion or says why not, and every criterion the checker
// can report belongs to a feature. Pure: no server, no model.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

import { checkAcceptance, type PipelineRecord, type SiteRecord } from "../src/acceptance/check.ts";
import { checkDashboard } from "../src/acceptance/check-dashboard.ts";
import { checkMorningAct } from "../src/acceptance/check-morning.ts";
import { checkNight } from "../src/acceptance/check-night.ts";
import { checkScenario } from "../src/acceptance/check-scenario.ts";
import { FEATURES } from "../src/acceptance/features.ts";

const ROOT = new URL("../", import.meta.url);
const readme = readFileSync(new URL("docs/reference.md", ROOT), "utf8");

/** The ### headings between "## Pipeline MCP server" and "## Hermes adapter": the pipeline's features. */
function featureSections(): string[] {
  const start = readme.indexOf("\n## Pipeline MCP server");
  const end = readme.indexOf("\n## Hermes adapter");
  assert.ok(start >= 0 && end > start, "docs/reference.md keeps its Pipeline MCP server and Hermes adapter sections");
  return [...readme.slice(start, end).matchAll(/^### (.+)$/gm)].map((m) => (m[1] as string).trim());
}

/** Every criterion id the checker can report, from a live and a dry run with nothing in them. */
function reportedIds(): string[] {
  const site: SiteRecord = { submissions: [], events: [], accounts: [], mail: [] };
  const night = { discovery: [], drafts: [], formValues: [] };
  const ids = new Set<string>();
  for (const dryRun of [true, false]) {
    const pipeline: PipelineRecord = { run: { id: "r", dryRun, status: "finished", phase: "reporting" }, jobs: [], night };
    for (const c of [...checkAcceptance(site, pipeline, { linkedinCap: 2 }), ...checkScenario(pipeline), ...checkNight(pipeline), ...checkDashboard(pipeline, null), checkMorningAct("/nonexistent/morning.json")]) {
      ids.add(c.id.startsWith("posting-") ? "posting-*" : c.id);
    }
  }
  return [...ids];
}

describe("the acceptance run covers the reference's features", () => {
  test("every feature section of the pipeline part is listed, and every listed section exists", () => {
    assert.deepEqual(FEATURES.map((f) => f.section).sort(), featureSections().sort());
  });

  test("each feature has a criterion, or says why not and names an existing test, never both", () => {
    for (const f of FEATURES) {
      if (f.notCovered === undefined) assert.ok(f.criteria.length > 0, `${f.section} names a criterion or a reason`);
      else {
        assert.equal(f.criteria.length, 0, `${f.section} is either covered or not`);
        assert.ok(f.notCovered.reason.trim().length > 0, `${f.section} gives a reason`);
        assert.ok(existsSync(new URL(f.notCovered.test, ROOT)), `${f.section}: ${f.notCovered.test} exists`);
      }
    }
  });

  test("every criterion a feature names exists, and every criterion the checker reports belongs to a feature", () => {
    const reported = reportedIds();
    const named = new Set(FEATURES.flatMap((f) => f.criteria));
    for (const id of named) assert.ok(reported.includes(id), `${id} is a criterion the checker reports`);
    for (const id of reported) assert.ok(named.has(id), `${id} belongs to a feature`);
  });
});
