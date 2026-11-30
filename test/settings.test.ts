// The settings store: a typed value per setting, the same validation the YAML loaders make, a
// history of changes and a reset to default. Read back through the loaders the services use.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadBoards } from "../src/boards/config.ts";
import { loadSearch } from "../src/discovery/search.ts";
import { loadManual } from "../src/discovery/registry.ts";
import { DEFAULT_PIPELINE_CONFIG, loadPipelineConfig } from "../src/pacing/config.ts";
import { Settings, SettingsError } from "../src/settings/store.ts";

test("a store with nothing set loads as the defaults", () => {
  const settings = Settings.memory();
  assert.deepEqual(loadPipelineConfig(settings), DEFAULT_PIPELINE_CONFIG);
  assert.equal(loadSearch(settings).batchSize, 15);
  assert.deepEqual(loadBoards(settings), { sites: [], searches: [] });
  assert.deepEqual(loadManual(settings).entries, []);
});

test("a saved value is what the loaders read, and survives reopening the database", () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-settings-"));
  try {
    const first = Settings.open(dir);
    first.apply({ set: { "search.titles.en": [" Python ", "Python", "Data"], "search.job_boards.keywords": ["Werkstudent KI"], "pipeline.caps.linkedin.views": null, "pipeline.timezone": "Europe/Lisbon" } }, "test");
    first.close();
    const settings = Settings.open(dir);
    assert.deepEqual(loadSearch(settings).titles, ["Python", "Data"]);
    assert.equal(loadBoards(settings).searches[0]?.keywords, "Werkstudent KI");
    assert.equal(loadPipelineConfig(settings).caps.linkedin.view, null);
    assert.equal(loadPipelineConfig(settings).timezone, "Europe/Lisbon");
    settings.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a value the loaders would refuse is refused whole, naming the problem, and nothing changes", () => {
  const settings = Settings.memory();
  assert.throws(() => settings.apply({ set: { "search.batch_size": 20, "search.scoring.weights.angle": 0.5 } }, "test"), (e: unknown) => e instanceof SettingsError && /must sum to 1/.test(e.message));
  assert.equal(settings.get("search.batch_size"), 15);
  assert.throws(() => settings.set("pipeline.pacing.max_gap_seconds", 5, "test"), /less than min_gap_seconds/);
  assert.throws(() => settings.set("pipeline.notifications.quiet_hours.start", "08:00", "test"), /must differ/);
  assert.throws(() => settings.set("pipeline.timezone", "Not/AZone", "test"), /not a known time zone/);
  assert.throws(() => settings.set("search.freshness_days", 0, "test"), /whole number from 1/);
  assert.throws(() => settings.set("search.nothing", 1, "test"), /is no setting/);
  // Weights that move together are accepted.
  settings.apply({ set: { "search.scoring.weights.angle": 0.2, "search.scoring.weights.must_haves": 0.4 } }, "test");
  assert.equal(loadSearch(settings).weights.angle, 0.2);
});

test("an agent's model is checked against the agent chosen with it", () => {
  const settings = Settings.memory();
  assert.throws(() => settings.set("agent.effort", "turbo", "test"), (e: unknown) => e instanceof SettingsError && e.problems[0]?.key === "agent.effort");
  settings.apply({ set: { "agent.kind": "claude", "agent.model": "opus", "agent.effort": "high" } }, "test");
  assert.deepEqual(settings.env(), { AUTOPILOT_AGENT: "claude", AUTOPILOT_AGENT_MODEL: "opus", AUTOPILOT_AGENT_EFFORT: "high" });
});

test("each change is in the history, reset puts the default back, and a restart-only setting says so", () => {
  const settings = Settings.memory();
  const [change] = settings.set("model.api", "http://localhost:11434/v1", "dashboard");
  assert.deepEqual([change?.from, change?.to, change?.restart], ["", "http://localhost:11434/v1", true]);
  assert.equal(settings.set("search.batch_size", 10, "cli")[0]?.restart, false);
  assert.deepEqual(settings.set("search.batch_size", 10, "cli"), [], "setting the same value again changes nothing");
  settings.reset("search.batch_size", "dashboard");
  assert.equal(settings.get("search.batch_size"), 15);
  const log = settings.history("search.batch_size");
  assert.deepEqual(log.map((h) => [h.from, h.to, h.by]), [[10, 15, "dashboard"], [null, 10, "cli"]]);
  assert.equal(settings.list().find((s) => s.def.key === "search.batch_size")?.isSet, false);
});
