// The board command: what a drawing of the run reads, following jobs as they move and naming
// the agent that holds one.

import assert from "node:assert/strict";
import { test } from "node:test";

import { tailoringCore } from "./core-tasks-kit.ts";

const column = (board: Record<string, any>, stage: string): Record<string, any> => board["stages"].find((s: any) => s.stage === stage);

test("the board counts each source and stage, follows a job as it moves and names the agent working", async (t) => {
  const kit = await tailoringCore(t);
  const before = await kit.give("get_board", {}, "dashboard");
  assert.equal(before["run"].status, "running");
  assert.deepEqual(before["sources"], [{ source: "greenhouse", found: 8, selected: 2 }]);
  assert.deepEqual([column(before, "sourced").count, column(before, "checked_open").count, before["agents"]], [8, 2, []]);
  assert.ok(column(before, "scored").count >= 2);
  const task = (await kit.give("next_task"))["task"];
  assert.deepEqual((await kit.give("get_board", {}, "dashboard"))["agents"], [{ stage: "tailored", agent: "a", jobId: task.jobId }]);
  await kit.give("report_task", { task_id: task.id, outcome: "needs_you", reason: "a CAPTCHA" });
  const after = await kit.give("get_board", {}, "dashboard");
  assert.deepEqual([column(after, "checked_open").count, column(after, "needs_you").count, after["agents"]], [1, 1, []]);
  // How many jobs of the batch have come through a stage, wherever they stand now.
  assert.deepEqual(["sourced", "selected", "checked_open", "tailored", "needs_you"].map((s) => column(after, s).reached), [8, 2, 2, 0, 1]);
  assert.deepEqual(column(after, "needs_you").jobs.map((j: any) => [j.id, j.why]), [[task.jobId, "a CAPTCHA"]]);
});
