// The Mac stays awake until the run completes, not only until a set hour: the pipeline,
// as the launcher starts it (AUTOPILOT_KEEP_AWAKE), holds caffeinate while a run runs and
// lets go when it ends. A stand-in caffeinate on PATH records its pid and arguments.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { setTimeout as pause } from "node:timers/promises";

import { PipelineHarness } from "./harness.ts";

test("the Mac is kept awake while a run runs: taken at start and resume, let go when the run ends", async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "autopilot-awake-"));
  const log = join(bin, "log");
  writeFileSync(join(bin, "caffeinate"), `#!/bin/sh\necho "$$ $*" >> '${log}'\nexec sleep 60\n`);
  chmodSync(join(bin, "caffeinate"), 0o755);
  const h = new PipelineHarness({
    PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`,
    AUTOPILOT_KEEP_AWAKE: "1",
    AUTOPILOT_KEEP_AWAKE_CHECK_MS: "100",
  });
  const started = (): { pid: number; args: string }[] =>
    existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map((l) => ({ pid: Number(l.split(" ")[0]), args: l.slice(l.indexOf(" ") + 1) }))
      : [];
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (what: string, done: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !done(); i++) await pause(100);
    assert.ok(done(), what);
  };
  t.after(async () => {
    await h.dispose();
    for (const c of started()) if (alive(c.pid)) process.kill(c.pid);
    rmSync(bin, { recursive: true, force: true });
  });

  await h.start();
  await pause(500);
  assert.equal(started().length, 0, "no run, nothing held");

  assert.notEqual((await h.call("start_run", { dry_run: true })).isError, true);
  await until("held once the run runs", () => started().length === 1);
  const first = started()[0];
  assert.ok(first);
  // No -t: there is no hour at which it lets go. -w: it never outlives the pipeline.
  assert.match(first.args, /^-i -m -s -w \d+$/);
  await pause(500);
  assert.equal(started().length, 1, "held once, not once per check");
  assert.ok(alive(first.pid));

  assert.notEqual((await h.call("stop_run", { reason: "The user stops it" })).isError, true);
  await until("let go when the run ends", () => !alive(first.pid));

  assert.notEqual((await h.call("resume_run")).isError, true);
  await until("held again when it resumes", () => started().length === 2);
});
