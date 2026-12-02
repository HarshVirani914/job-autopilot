// The contract every stage an agent works keeps, run against each implementation: what a task
// of it hands out, that it is not reported done before its work is done, where done and failed
// take the job, and that a second attempt goes on from the first. A new stage needs a fixture here.

import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { STAGES } from "../src/core/stages.ts";
import { AGENT_STAGES } from "../src/core/work/list.ts";
import { FRONT_MATTER, tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;
const FAKE_CV = new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname;

interface Fixture {
  env: Record<string, string>;
  seed(data: string): void;
  /** Does a task's work through the stage's own commands. */
  work(give: TaskKit["give"], taskId: string): Promise<void>;
}

const FIXTURES: Record<string, Fixture> = {
  tailor: {
    env: { AUTOPILOT_CV_SCRIPT: FAKE_CV },
    seed: (data) => cpSync(LIBRARY, join(data, "library"), { recursive: true }),
    async work(give, task_id) {
      await give("record_job_posting", { task_id, front_matter: FRONT_MATTER });
      await give("run_cv", { task_id, command: "fit" });
      await give("record_fit", { task_id, judgements: [{ must: "Works well in a team", status: "have" }], verdict: "apply", reason: "fits" });
      await give("build_application", { task_id });
    },
  },
};

for (const stage of AGENT_STAGES) {
  const fixture = FIXTURES[stage.kind];

  test(`stage ${stage.kind}: it takes jobs from stages before the one it reaches`, () => {
    assert.ok(fixture, `no fixture for ${stage.kind}`);
    assert.ok(stage.takes.length > 0);
    for (const from of stage.takes) assert.ok(STAGES.indexOf(from) < STAGES.indexOf(stage.reaches), from);
  });

  test(`stage ${stage.kind}: a task is done only after its work, and the job reaches ${stage.reaches}`, async (t) => {
    const f = fixture as Fixture;
    const { give, data } = await tailoringCore(t, { batch: 1, env: f.env });
    f.seed(data);
    const task = (await give("next_task"))["task"];
    assert.equal(task.kind, stage.kind);
    stage.handed.parse(Object.fromEntries(Object.entries(task).filter(([key]) => !["id", "kind", "jobId", "expiresAt"].includes(key))));
    await assert.rejects(give("report_task", { task_id: task.id, outcome: "done" }), { name: "Refusal" });
    await f.work(give, task.id);
    const record = await give("report_task", { task_id: task.id, outcome: "done" });
    assert.equal(record["progress"].state, stage.reaches);
    assert.deepEqual([record["stages"].at(-1).stage, record["stages"].at(-1).tookIn], [stage.reaches, { task: task.id }]);
  });

  test(`stage ${stage.kind}: failed parks the job, and the next attempt goes on from what was recorded`, async (t) => {
    const f = fixture as Fixture;
    const { give, data } = await tailoringCore(t, { batch: 1, env: f.env });
    f.seed(data);
    const first = (await give("next_task"))["task"];
    await f.work(give, first.id);
    const parked = await give("report_task", { task_id: first.id, outcome: "failed", reason: "not now" });
    assert.deepEqual([parked["progress"].state, parked["progress"].why], ["retrying", "not now"]);
    await give("retry_job", { job_id: first.jobId });
    const second = (await give("next_task"))["task"];
    assert.equal((await give("report_task", { task_id: second.id, outcome: "done" }))["progress"].state, stage.reaches);
  });
}

test("the core reaches the tailoring modules through the tailoring stage alone", () => {
  const core = new URL("../src/core", import.meta.url).pathname;
  const files = readdirSync(core, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  assert.deepEqual(files.filter((f) => /from "(\.\.\/)+tailoring\//.test(readFileSync(join(core, f), "utf8"))), [join("work", "tailor.ts")]);
});
