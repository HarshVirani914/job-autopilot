// What the new core tells the user: a job that starts to need them, a run that stops and a
// model that stops answering, each once, however often the core is reopened. The test plays
// the agent and collects what the core hands its host to tell.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import type { CoreNotice } from "../src/core/core.ts";
import { FAKE_CV, readyToStage, setSetting, tailorNext } from "./core-apply-kit.ts";
import { startCore } from "./core-kit.ts";
import { tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

/** Lets the pipeline work until `ready`, or for a moment when nothing is awaited. */
async function work(kit: TaskKit, ready?: () => boolean): Promise<void> {
  const halt = kit.orchestrate();
  if (!ready) await sleep(200);
  for (const end = Date.now() + 20_000; ready && Date.now() < end && !ready(); ) await sleep(20);
  await halt();
  assert.ok(!ready || ready(), "the notice did not come");
}

async function noticed(t: TestContext, options: Parameters<typeof tailoringCore>[1] = {}) {
  const told: CoreNotice[] = [];
  const kit = await tailoringCore(t, { ...options, notify: (n) => void told.push(n) });
  return { ...kit, told };
}

test("a job handed to the user is told once, also after the core is reopened", async (t) => {
  const kit = await noticed(t, { batch: 1 });
  const task = (await kit.give("next_task"))["task"];
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "captcha on the form" });
  await work(kit, () => kit.told.length > 0);
  kit.reopen();
  await work(kit);
  const [notice, ...rest] = kit.told;
  assert.deepEqual(rest, []);
  assert.ok(notice?.kind === "needs_you");
  assert.deepEqual([notice.jobId, notice.company, notice.reason], [task.jobId, "Scored GmbH", "captcha on the form"]);
  assert.ok(notice.title && notice.url?.startsWith("http"));
});

test("jobs that wait for approval are told as approvals", async (t) => {
  const kit = await noticed(t, { batch: 1, env: { AUTOPILOT_CV_SCRIPT: FAKE_CV } });
  await readyToStage(kit.data);
  setSetting(kit.data, "pipeline.approval.watched_companies", ["Scored"]);
  const jobId = await tailorNext(kit.give);
  await work(kit, () => kit.told.length > 0);
  const [notice] = kit.told;
  assert.ok(notice?.kind === "approval");
  assert.deepEqual(notice.jobs.map((j) => j.jobId), [jobId]);
  assert.match(notice.jobs[0]?.reason ?? "", /watch list/);
});

test("a job the user dealt with before it was told is not told", async (t) => {
  const kit = await noticed(t, { batch: 1 });
  const task = (await kit.give("next_task"))["task"];
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "login" });
  await kit.give("skip_job", { job_id: task.jobId }, "dashboard");
  await work(kit);
  assert.deepEqual(kit.told, []);
});

test("a stopped run is told once with its counts; closing it says nothing more", async (t) => {
  const kit = await noticed(t, { batch: 1 });
  const task = (await kit.give("next_task"))["task"];
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "login" });
  await work(kit, () => kit.told.length > 0);
  await kit.give("stop_run", { reason: "The user asked to stop" });
  await work(kit, () => kit.told.length > 1);
  await kit.give("close_run");
  await work(kit);
  assert.deepEqual(kit.told.slice(1), [{ kind: "run_stopped", dryRun: false, reason: "The user asked to stop", counts: { applied: 0, needsYou: 1, waiting: 0 } }]);
});

test("a notifier that fails does not stop the pipeline, and what it failed on is not told again", async (t) => {
  let calls = 0;
  const kit = await tailoringCore(t, {
    batch: 1,
    notify: () => {
      calls += 1;
      throw new Error("no notifier here");
    },
  });
  const task = (await kit.give("next_task"))["task"];
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "login" });
  await work(kit, () => calls > 0);
  await kit.give("stop_run");
  await work(kit, () => calls > 1);
  assert.equal(calls, 2);
});

test("a model that stops answering is told", async (t) => {
  const kit = await noticed(t, { batch: 1, model: { state: () => "down", error: () => "connection refused", check: async () => undefined } });
  await work(kit, () => kit.told.length > 0);
  await work(kit);
  assert.deepEqual(kit.told, [{ kind: "run_paused", reason: "the model is unreachable: connection refused" }]);
});

test("the service keeps the Mac awake for a run of the core and posts its end to the chat", async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "otium-notices-"));
  const chat = join(bin, "chat.txt");
  const awake = join(bin, "awake.txt");
  writeFileSync(join(bin, "caffeinate"), `#!/bin/sh\necho $$ >> '${awake}'\nexec sleep 60\n`, { mode: 0o755 });
  const kit = await startCore(t, {
    env: { PATH: `${bin}${delimiter}${process.env["PATH"] ?? ""}`, AUTOPILOT_KEEP_AWAKE: "1", AUTOPILOT_KEEP_AWAKE_CHECK_MS: "100", AUTOPILOT_CHAT_COMMAND: `cat >> '${chat}'` },
  });
  const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");
  const until = async (what: string, done: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !done(); i++) await sleep(100);
    assert.ok(done(), what);
  };
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let pid = 0;
  t.after(() => {
    if (pid && alive(pid)) process.kill(pid);
    rmSync(bin, { recursive: true, force: true });
  });
  assert.equal((await kit.mcp.give("start_run", { dry_run: true })).refused, null);
  await until("caffeinate taken", () => read(awake) !== "");
  pid = Number(read(awake).trim().split("\n")[0]);
  assert.equal((await kit.mcp.give("stop_run", { reason: "Enough for today" })).refused, null);
  await until("caffeinate let go", () => !alive(pid));
  await until("the end told", () => read(chat).includes("Dry run stopped: Enough for today."));
  assert.match(read(chat), /0 submitted, 0 need you, 0 wait for approval\./);
});
