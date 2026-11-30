// The settings store: a typed value per setting, the same validation the YAML loaders make, a
// history of changes and a reset to default. Read back through the loaders the services use.

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { loadBoards } from "../src/boards/config.ts";
import { loadSearch } from "../src/discovery/search.ts";
import { loadManual } from "../src/discovery/registry.ts";
import { DEFAULT_PIPELINE_CONFIG, loadPipelineConfig } from "../src/pacing/config.ts";
import { firstStart, importFiles, writeExport } from "../src/settings/files.ts";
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

test("the first start imports the files once and leaves them alone; the store is the truth afterwards", () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-first-"));
  try {
    const files = { search: join(dir, "search.yml"), pipeline: join(dir, "pipeline.yml"), env: join(dir, "autopilot.env") };
    const search = "titles:\n  en: [Python, RAG]\nbatch_size: 9\nlegacy_key: 1\n";
    writeFileSync(files.search, search);
    writeFileSync(files.pipeline, "caps:\n  linkedin:\n    views: 12\n    applications: null\nrun_window: 22:00-06:00\n");
    writeFileSync(files.env, "AUTOPILOT_AGENT=codex\nAUTOPILOT_LISA_API=https://old.example/v1\nAUTOPILOT_LISA_MODELS=a, b\nAUTOPILOT_DATA=/somewhere\n");
    const settings = Settings.memory();
    const report = firstStart(settings, files);
    assert.deepEqual(report?.ignored.sort(), ["autopilot.env: AUTOPILOT_DATA", "pipeline: run_window", "search: legacy_key"]);
    assert.deepEqual(loadSearch(settings).titles, ["Python", "RAG"]);
    assert.equal(loadSearch(settings).batchSize, 9);
    assert.deepEqual([loadPipelineConfig(settings).caps.linkedin.view, loadPipelineConfig(settings).caps.linkedin.apply], [12, null]);
    assert.deepEqual(settings.env(), { AUTOPILOT_AGENT: "codex", AUTOPILOT_MODEL_API: "https://old.example/v1", AUTOPILOT_MODEL_MODELS: "a,b" });
    assert.equal(readFileSync(files.search, "utf8"), search, "the file is not changed");

    settings.set("search.batch_size", 5, "dashboard");
    writeFileSync(files.search, "batch_size: 30\n");
    assert.equal(firstStart(settings, files), null, "a second start imports nothing");
    assert.equal(loadSearch(settings).batchSize, 5);

    // A value set before the files were first seen is the user's: the import only fills in defaults.
    writeFileSync(files.search, search);
    const earlier = Settings.memory();
    earlier.set("search.batch_size", 3, "cli");
    firstStart(earlier, files);
    assert.equal(loadSearch(earlier).batchSize, 3);
    assert.deepEqual(loadSearch(earlier).titles, ["Python", "RAG"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a value the files hold that is refused is reported and the rest is imported", () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-refused-"));
  try {
    writeFileSync(join(dir, "search.yml"), "batch_size: 0\nfreshness_days: 21\n");
    const settings = Settings.memory();
    const report = importFiles(settings, { search: join(dir, "search.yml") }, "import");
    assert.deepEqual(report.refused.map((r) => r.key), ["search.batch_size"]);
    assert.equal(loadSearch(settings).freshnessDays, 21);
    assert.equal(loadSearch(settings).batchSize, 15);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("export writes files the loaders read back as the same settings, and no secret", () => {
  const settings = Settings.memory();
  settings.apply({ set: { "search.titles.en": ["Python"], "search.job_boards.keywords": ["KI"], "pipeline.caps.xing.views": 7, "pipeline.accounts.address": "jobs@example.org", "companies.companies": [{ system: "personio", board: "acme" }], "agent.kind": "claude", "model.models": ["a", "b"] } }, "test");
  const dir = mkdtempSync(join(tmpdir(), "otium-export-"));
  try {
    const written = writeExport(settings, dir);
    assert.deepEqual(written.map((p) => p.slice(dir.length + 1)).sort(), ["autopilot.env", "companies.yml", "pipeline.yml", "search.yml"]);
    assert.equal(readFileSync(join(dir, "autopilot.env"), "utf8").split("\n").filter((l) => !l.startsWith("#") && l).join(","), "AUTOPILOT_AGENT=claude,AUTOPILOT_MODEL_MODELS=a,b");
    assert.deepEqual(loadSearch(join(dir, "search.yml")), loadSearch(settings));
    assert.deepEqual(loadBoards(join(dir, "search.yml")), loadBoards(settings));
    assert.deepEqual(loadPipelineConfig(join(dir, "pipeline.yml")), loadPipelineConfig(settings));
    assert.deepEqual(loadManual(join(dir, "companies.yml")).entries, loadManual(settings).entries);
    const again = Settings.memory();
    importFiles(again, { search: join(dir, "search.yml"), pipeline: join(dir, "pipeline.yml"), companies: join(dir, "companies.yml"), env: join(dir, "autopilot.env") }, "import");
    assert.deepEqual(again.document("search"), settings.document("search"));
    assert.deepEqual(again.env(), settings.env());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
