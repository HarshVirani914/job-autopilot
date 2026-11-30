// `otium settings`: list, get, set, reset and history over the same store and checks as the dashboard,
// and the import and export of the old files.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadContext } from "../src/cli/context.ts";
import { runSettings } from "../src/cli/settings.ts";
import { macSystem } from "../src/cli/system.ts";
import { loadSearch } from "../src/discovery/search.ts";
import { Settings } from "../src/settings/store.ts";

function run(settings: Settings, root: string, ...args: string[]) {
  const out: string[] = [];
  const err: string[] = [];
  const code = runSettings(args, loadContext(root, macSystem(), {}), settings, (l) => out.push(l), (l) => err.push(l));
  return { code, out, err: err.join("") };
}

test("set changes a setting as the dashboard would, names what changed and says what needs a restart", () => {
  const root = mkdtempSync(join(tmpdir(), "otium-cli-settings-"));
  const settings = Settings.memory();
  assert.deepEqual(run(settings, root, "set", "search.batch_size", "9").out, ["search.batch_size: 15 -> 9"]);
  assert.equal(loadSearch(settings).batchSize, 9);
  assert.deepEqual(run(settings, root, "set", "search.titles.en", "Python,", "Data", "Engineer").out, ["search.titles.en: (none) -> Python, Data, Engineer"]);
  assert.deepEqual(run(settings, root, "set", "pipeline.caps.linkedin.views", "none").out, ["pipeline.caps.linkedin.views: 40 -> (none)"]);
  assert.deepEqual(run(settings, root, "set", "pipeline.notifications.silent", "on").out, ["pipeline.notifications.silent: false -> true"]);
  const model = run(settings, root, "set", "model.api", "http://localhost:11434/v1");
  assert.match(model.out.join("\n"), /services restart: otium stop, then otium start/);
  assert.deepEqual(run(settings, root, "get", "search.titles.en").out, ['["Python","Data","Engineer"]']);
  assert.deepEqual(run(settings, root, "set", "search.batch_size", "9").out, ["Nothing changed."]);
});

test("a refused value, an unknown key and a bad word are reported with a non-zero exit, and nothing changes", () => {
  const root = mkdtempSync(join(tmpdir(), "otium-cli-settings-"));
  const settings = Settings.memory();
  const weights = run(settings, root, "set", "search.scoring.weights.angle", "0.5");
  assert.equal(weights.code, 1);
  assert.match(weights.err, /must sum to 1/);
  assert.match(run(settings, root, "set", "search.batch_siz", "3").err, /is no setting\. Did you mean: .*search\.batch_size/);
  assert.match(run(settings, root, "set", "pipeline.notifications.silent", "maybe").err, /is on or off/);
  assert.match(run(settings, root, "set", "search.batch_size", "zero").err, /whole number/);
  assert.equal(run(settings, root, "set", "search.batch_size").code, 1);
  assert.equal(run(settings, root, "bogus").code, 2);
  assert.equal(settings.history().length, 0);
});

test("list shows every setting by topic and marks those that were set; reset and history follow the changes", () => {
  const root = mkdtempSync(join(tmpdir(), "otium-cli-settings-"));
  const settings = Settings.memory();
  run(settings, root, "set", "search.freshness_days", "14");
  const listed = run(settings, root, "list", "places and language").out;
  assert.equal(listed[0], "Places and language");
  assert.ok(listed.includes("  * search.freshness_days = 14"));
  assert.ok(listed.includes("    search.german.max_level = native"));
  assert.match(run(settings, root, "list", "nonsense").err, /No topic/);

  assert.deepEqual(run(settings, root, "reset", "search.freshness_days").out, ["search.freshness_days: 14 -> 30"]);
  const log = run(settings, root, "history", "search.freshness_days").out;
  assert.equal(log.length, 2);
  assert.match(log[0] ?? "", /search\.freshness_days: 14 -> 30 {2}\(cli\)$/);
});

test("export writes the four files without a secret, and import reads them back", () => {
  const root = mkdtempSync(join(tmpdir(), "otium-cli-settings-"));
  const settings = Settings.memory();
  run(settings, root, "set", "agent.kind", "codex");
  const exported = run(settings, root, "export", "backup");
  assert.equal(exported.code, 0, exported.err);
  for (const name of ["search.yml", "pipeline.yml", "companies.yml", "autopilot.env"]) assert.ok(existsSync(join(root, "backup", name)), name);
  assert.match(readFileSync(join(root, "backup", "autopilot.env"), "utf8"), /^AUTOPILOT_AGENT=codex$/m);

  writeFileSync(join(root, "backup", "search.yml"), "batch_size: 7\n");
  const other = Settings.memory();
  const read = run(other, root, "import", join(root, "backup", "search.yml"), join(root, "backup", "autopilot.env"));
  assert.equal(read.code, 0, read.err);
  assert.equal(loadSearch(other).batchSize, 7);
  assert.equal(other.get("agent.kind"), "codex");
  assert.match(run(other, root, "import", "notes.txt").err, /not one of search\.yml/);
});
