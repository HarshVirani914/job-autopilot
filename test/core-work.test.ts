// The contract every stage an agent works keeps, run against each implementation: what a task
// of it hands out, that it is not reported done before its work is done, where done and failed
// take the job, and that a second attempt goes on from the first. A new stage needs a fixture here.

import assert from "node:assert/strict";
import { cpSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { STAGES } from "../src/core/stages.ts";
import { AGENT_STAGES } from "../src/core/work/list.ts";
import { confirmationOf, fakeBrowser, readyToStage, setSetting, tailorNext, type FakeBrowser } from "./core-apply-kit.ts";
import { FRONT_MATTER, tailoringCore, type TaskKit } from "./core-tasks-kit.ts";

const LIBRARY = new URL("./fixtures/resumes/library", import.meta.url).pathname;
const FAKE_CV = new URL("./fixtures/fake-cv.mjs", import.meta.url).pathname;

interface Fixture {
  env: Record<string, string>;
  browser?: FakeBrowser;
  /** The job board the posting is read from, where the stage works a board's listing. */
  portal?: NonNullable<Parameters<typeof tailoringCore>[1]>["portal"];
  /** Takes the run to where a task of the stage waits. */
  seed(kit: TaskKit): Promise<void>;
  /** Does a task's work through the stage's own commands. */
  work(give: TaskKit["give"], task: Record<string, any>): Promise<void>;
  /** Does a part of the work after which the task may still fail and be tried again. */
  partial(give: TaskKit["give"], task: Record<string, any>): Promise<void>;
  /** What a second attempt still has to do after `partial` before it can be reported done. */
  rest(give: TaskKit["give"], task: Record<string, any>): Promise<void>;
}

async function tailorWork(give: TaskKit["give"], { id: task_id }: Record<string, any>): Promise<void> {
  await give("record_job_posting", { task_id, front_matter: FRONT_MATTER });
  await give("run_cv", { task_id, command: "fit" });
  await give("record_fit", { task_id, judgements: [{ must: "Works well in a team", status: "have" }], verdict: "apply", reason: "fits" });
  await give("build_application", { task_id });
}

const browser = fakeBrowser();

async function submit(give: TaskKit["give"], task: Record<string, any>): Promise<void> {
  await give("ready_to_submit", { task_id: task["id"] });
  browser.show(confirmationOf(task["applyUrl"]));
  await give("record_submission", { task_id: task["id"] });
}

const LISTING = {
  id: "100",
  url: "https://www.linkedin.com/jobs/view/100/",
  title: "AI Engineer",
  company: "Fresh GmbH",
  location: "Munich, Germany",
  description: "Python and machine learning.",
  postedAt: null,
  companyApplyUrl: null,
};
const listing = fakeBrowser();

async function follow(give: TaskKit["give"], task: Record<string, any>): Promise<void> {
  listing.show("https://boards.greenhouse.io/freshco/jobs/4242");
  await give("record_route", { task_id: task["id"], outcome: "found" });
}

const FIXTURES: Record<string, Fixture> = {
  route: {
    env: {},
    browser: listing,
    portal: { site: "linkedin", postings: [LISTING] },
    seed: async () => undefined,
    work: follow,
    partial: async (give, task) => void (await give("open_board_page", { task_id: task["id"], url: task["postingUrl"] })),
    rest: follow,
  },
  tailor: {
    env: { AUTOPILOT_CV_SCRIPT: FAKE_CV },
    seed: async ({ data }) => cpSync(LIBRARY, join(data, "library"), { recursive: true }),
    work: tailorWork,
    partial: tailorWork,
    rest: async () => undefined,
  },
  apply: {
    env: { AUTOPILOT_CV_SCRIPT: FAKE_CV },
    browser,
    async seed(kit) {
      await readyToStage(kit.data);
      setSetting(kit.data, "pipeline.approval.new_system", false);
      await kit.settle(await tailorNext(kit.give), "staged");
    },
    work: submit,
    partial: async (give, task) => void (await give("count_step", { task_id: task["id"], url: task["applyUrl"] })),
    rest: submit,
  },
};

for (const stage of AGENT_STAGES) {
  const fixture = FIXTURES[stage.kind];

  test(`stage ${stage.kind}: it takes jobs from stages before the one it reaches`, () => {
    assert.ok(fixture, `no fixture for ${stage.kind}`);
    assert.ok(stage.takes.length > 0);
    if (stage.keeps) return assert.ok(stage.takes.includes(stage.reaches));
    for (const from of stage.takes) assert.ok(STAGES.indexOf(from) < STAGES.indexOf(stage.reaches), from);
  });

  test(`stage ${stage.kind}: a task is done only after its work, and the job reaches ${stage.reaches}`, async (t) => {
    const f = fixture as Fixture;
    const kit = await tailoringCore(t, { batch: 1, env: f.env, ...(f.browser ? { browser: f.browser } : {}), ...(f.portal ? { portal: f.portal } : {}) });
    const { give } = kit;
    await f.seed(kit);
    const task = (await give("next_task"))["task"];
    assert.equal(task.kind, stage.kind);
    stage.handed.parse(Object.fromEntries(Object.entries(task).filter(([key]) => !["id", "kind", "jobId", "expiresAt"].includes(key))));
    await assert.rejects(give("report_task", { task_id: task.id, outcome: "done" }), { name: "Refusal" });
    await f.work(give, task);
    const record = await give("report_task", { task_id: task.id, outcome: "done" });
    assert.equal(record["progress"].state, stage.reaches);
    // A stage that keeps the job where it is passes no stage of its own: the job only goes on.
    if (stage.keeps) return assert.notEqual((await give("next_task"))["task"]?.kind, stage.kind);
    assert.deepEqual([record["stages"].at(-1).stage, record["stages"].at(-1).tookIn], [stage.reaches, { task: task.id }]);
  });

  test(`stage ${stage.kind}: failed parks the job, and the next attempt goes on from what was recorded`, async (t) => {
    const f = fixture as Fixture;
    const kit = await tailoringCore(t, { batch: 1, env: f.env, ...(f.browser ? { browser: f.browser } : {}), ...(f.portal ? { portal: f.portal } : {}) });
    const { give } = kit;
    await f.seed(kit);
    const first = (await give("next_task"))["task"];
    await f.partial(give, first);
    const parked = await give("report_task", { task_id: first.id, outcome: "failed", reason: "not now" });
    assert.deepEqual([parked["progress"].state, parked["progress"].why], ["retrying", "not now"]);
    await give("retry_job", { job_id: first.jobId });
    const second = (await give("next_task"))["task"];
    await f.rest(give, second);
    assert.equal((await give("report_task", { task_id: second.id, outcome: "done" }))["progress"].state, stage.reaches);
  });
}

test("the core reaches the tailoring modules through the tailoring stage alone", () => {
  const core = new URL("../src/core", import.meta.url).pathname;
  const files = readdirSync(core, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"));
  assert.deepEqual(files.filter((f) => /from "(\.\.\/)+tailoring\//.test(readFileSync(join(core, f), "utf8"))), [join("work", "tailor.ts")]);
});
