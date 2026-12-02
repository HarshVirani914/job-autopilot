// Run control on the new core: start, stop, resume and close, the refusals and the events,
// given through the agent tools, the dashboard's HTTP API and the CLI.

import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { openCore } from "../src/core/core.ts";
import { AGENT, makeReady, MODEL_ENV, startCore, type Surface } from "./core-kit.ts";

async function done(surface: Surface, command: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const answer = await surface.give(command, input);
  assert.equal(answer.refused, null, `${surface.name} ${command}`);
  return answer.data;
}

for (const name of ["mcp", "http", "cli"] as const) {
  test(`a run is started, stopped, resumed and closed over ${name}, and each change is an event`, async (t) => {
    const surface = (await startCore(t))[name];
    assert.equal((await done(surface, "get_status"))["run"], null);

    const started = (await done(surface, "start_run", { dry_run: true, reason: "tonight" }))["run"];
    assert.deepEqual([started.id, started.status, started.dryRun], ["run-1", "running", true]);
    assert.equal((await done(surface, "stop_run", { reason: "too slow" }))["run"].status, "stopped");
    assert.equal((await done(surface, "resume_run"))["run"].status, "running");
    await done(surface, "stop_run");
    assert.equal((await done(surface, "close_run"))["run"].status, "closed");

    const status = await done(surface, "get_status");
    assert.equal(status["run"].status, "closed");
    const who = name === "mcp" ? `agent:${AGENT}` : name === "http" ? "dashboard" : "cli";
    assert.deepEqual(
      status["events"].filter((e: any) => e.who !== "pipeline").map((e: any) => [e.kind, e.who, e.reason, e.change.from, e.change.to]),
      [
        ["run_started", who, "tonight", null, "running"],
        ["run_stopped", who, "too slow", "running", "stopped"],
        ["run_resumed", who, "no reason given", "stopped", "running"],
        ["run_stopped", who, "no reason given", "running", "stopped"],
        ["run_closed", who, "no reason given", "stopped", "closed"],
      ],
    );
    assert.ok(status["events"].every((e: any) => e.subject.id === "run-1" && !Number.isNaN(Date.parse(e.at))));

    const resumed = await surface.give("resume_run", { run_id: "run-1" });
    assert.equal(resumed.refused, "Run run-1 is closed, and a closed run is never resumed. Start a new run.");
    assert.equal((await done(surface, "start_run"))["run"].id, "run-2");
  });
}

test("a refused command changes nothing and appends no event", async (t) => {
  const { mcp } = await startCore(t);
  await done(mcp, "start_run");
  assert.notEqual((await mcp.give("start_run")).refused, null);
  assert.notEqual((await mcp.give("close_run")).refused, null);
  const status = await done(mcp, "get_status");
  assert.equal(status["run"].status, "running");
  assert.equal(status["events"].filter((e: any) => e.who !== "pipeline").length, 1);
});

// Reaches into the database: no command edits an event, which is the point.
test("the database itself refuses to edit or delete an event, or to reopen a closed run", async () => {
  const dir = mkdtempSync(join(tmpdir(), "otium-core-"));
  makeReady(dir);
  const core = openCore(dir, undefined, { env: { ...MODEL_ENV, AUTOPILOT_PIPELINE_TOKEN: "t".repeat(64) } });
  await core.give("start_run", {}, "cli");
  await core.give("stop_run", {}, "cli");
  await core.give("close_run", {}, "cli");
  core.close();
  const db = new DatabaseSync(join(dir, "otium.db"));
  assert.throws(() => db.exec("UPDATE core_events SET reason = 'x'"), /never edited/);
  assert.throws(() => db.exec("DELETE FROM core_events"), /never deleted/);
  assert.throws(() => db.exec("UPDATE core_runs SET status = 'running'"), /never reopened/);
  db.close();
  openCore(dir).close();
});
