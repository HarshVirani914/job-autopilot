# Tasks and Leases Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** An agent claims a selected job's tailoring task under a lease and takes the job to `tailored` through core commands only.

**Architecture:** `Core.give` becomes async and gains a command kind whose slow work runs between two transactions. A task table in the core follows each job's state. One core module adapts the existing `src/tailoring` leaf modules.

**Tech Stack:** TypeScript run by Node 26 type stripping, `node:sqlite`, zod, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-02-tasks-and-leases-design.md` (issue #187, parent #181)

## Global Constraints

- Branch `feat/tasks` off `rework`; the pull request targets `rework`.
- Erasable TypeScript syntax only; local imports end in `.ts`.
- Each new file starts with a 2 to 5 line header; no issue numbers or dates in code comments. Exported functions get a one-line summary of behaviour and failure.
- `src/core` imports nothing from `src/pipeline/store*`, `states`, `flow`, `server` or `tools`, directly or indirectly (`test/core-boundary.test.ts`).
- A released migration is never edited; add a new one.
- Lease: 30 minutes. Task commands are given by agents only.
- Run only the touched test files, plus `npm run typecheck`.
- Fictional data only in tests (`examples/user-data`, `test/fixtures`).

## Review Focus

1. The user skips a job while `build_application` is running: the call is refused and nothing is recorded (Task 3).
2. A run is stopped while a task is held: every task command is refused; after resume the holder goes on (Task 2).
3. The service restarts while a task is held: the holder gets the same task back (Task 2).
4. The profile cannot be read when a task is claimed: a refusal naming it, and the task stays queued (Task 2).
5. A leaf module throws (`fit.md` missing, library id taken): a refusal with its message on the surface, not an internal error (Task 3).

---

### Task 1: `give` is async, with a command kind for slow work

**Files:**
- Create: `src/core/command.ts` (the `Command` types and the `changing`, `reading`, `working` helpers, moved out of `commands.ts`)
- Modify: `src/core/commands.ts`, `src/core/core.ts`, `src/core/mcp.ts`, `src/core/cli.ts`, `src/cli/main.ts`, `src/review/server.ts`
- Test: `test/core-runs.test.ts`, `test/core-jobs.test.ts`, `test/core-ledger.test.ts`, `test/core-preflight.test.ts`, `test/core-sourcing.test.ts`

**Interfaces:**
- Produces: `Core.give(name: string, input: unknown, who: Who): Promise<Record<string, unknown>>`; `runCoreCli(...): Promise<number>`.
- Produces: `working<I, S, R>(c: Omit<Definition,"input"> & { input: I; start(change: Change, input, places: Places): S; work(started: S, places: Places): Promise<R>; finish(change: Change, input, started: S, result: R): object }): Command`. `start` and `finish` each run in their own transaction, `work` in none.

- [ ] **Step 1:** In the five test files, `await` every in-process `core.give` and turn `assert.throws` around it into `assert.rejects`.
- [ ] **Step 2:** Run `npm run typecheck`. Expected: passes or flags only now-unneeded awaits; no behaviour change yet.
- [ ] **Step 3:** Move the command types and helpers to `command.ts`, add `working`, make `give` async and await it in every caller.
- [ ] **Step 4:** Run `npm run typecheck && node --test test/core-runs.test.ts test/core-jobs.test.ts test/core-ledger.test.ts test/core-preflight.test.ts test/core-sourcing.test.ts test/core-parity.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `refactor(core): commands may do slow work outside a transaction`.

### Task 2: Tasks, claims and leases

**Files:**
- Create: `src/core/tasks.ts` (task table and its rules), `src/core/task-commands.ts` (`next_task`, `renew_task`), `src/core/tailoring.ts` (what a task hands out), `test/core-tasks.test.ts`
- Modify: `src/core/db.ts`, `src/core/stages.ts`, `src/core/sourcing.ts`, `src/core/sourcing-store.ts`, `src/core/orchestrator.ts`, `src/core/commands.ts`, `test/core-parity.test.ts`

**Interfaces:**
- Migration: `core_tasks(number, run, job, kind, state, holder, expires_at)`, state one of `queued|held|done|failed|expired|cancelled`; unique index on `job` while queued or held, and on `holder` while held. `core_applications(run, job, folder, front_matter, intake, fit, commands, proposals)`, key `(run, job)`.
- Produces in `tasks.ts`:
  - `LEASE_MS = 30 * 60_000`
  - `syncTask(c: Change, jobId: string): void` queues a task when the job is `selected` or `checked_open`, is in the open run's batch and has none; cancels its queued or held task otherwise. Called by `stages.ts` after every move and by `sourcing.ts` once the selected posting is stored.
  - `expireTasks(c: Change): void` marks overdue held tasks `expired` and queues a new one.
  - `claimTask(c: Change, holder: string): Task | null`: the holder's held task (renewed), else the best-scored queued task of the running run; refused `No run is running.`
  - `heldTask(c: Change, taskId: string, holder: string): Task`: expires, checks and renews. `Task = { id: "task-N"; runId; jobId; expiresAt }`
- Produces: `holderOf(who: Who, worker?: string): string` is `who`, or `who/worker`.
- Produces: `postingOfJob(db, runId, jobId): Posting` in `sourcing-store.ts`.
- Refusals, verbatim: `There is no task task-9.` / `Task task-1 is held by <holder>, not <holder>.` / `Task task-1 is <state> and no longer current. Ask next_task for one.` / `Run run-1 is stopped, not running.`
- Command output of `next_task` (input `{ worker?: string }`): `{ task: null | { id, kind: "tailor", jobId, expiresAt, title, company, location, url, description, score, folder, sendDate, startDate }, sourcing: boolean }`. `folder` is `applications/{name}` from `folderName`, created at first claim and kept for later attempts. Dates come from `intakeFor` with the run's `startedAt`.
- `renew_task` (input `{ task_id, worker? }`) answers `{ task_id, expiresAt }`.
- Events on the job: `task_claimed`, `task_expired`, `task_cancelled`.
- First claim also advances the job `selected` to `checked_open` with `tookIn: { lastSeen }`, `produced: { checked: false, why }`.

- [ ] **Step 1: Write the failing tests** in `test/core-tasks.test.ts`. Open the core in process over a ready data directory (`makeReady`) with a mutable clock starting at `NOW`, the greenhouse fixture board with `batch_size: 2`, and `core.orchestrate(20)` until sourcing ends. Export that setup as `tailoringCore(t, env?)` for Task 3.

```ts
test("two agents never hold the same job's task", async (t) => {
  const { give } = await tailoringCore(t);
  const a = (await give("next_task", {}, "agent:a")).task;
  const b = (await give("next_task", {}, "agent:b")).task;
  assert.notEqual(a.jobId, b.jobId);
  assert.ok(a.score >= b.score);
  assert.equal((await give("next_task", {}, "agent:a")).task.id, a.id);
  assert.equal((await give("next_task", {}, "agent:c")).task, null);
  await assert.rejects(give("renew_task", { task_id: a.id }, "agent:b"), { message: `Task ${a.id} is held by agent:a, not agent:b.` });
  assert.equal((await give("get_job", { job_id: a.jobId }, "agent:a")).progress.state, "checked_open");
});

test("a lease that runs out returns the job to the queue and refuses the old task", async (t) => {
  const { give, pass } = await tailoringCore(t, { batch: 1 });
  const first = (await give("next_task", {}, "agent:a")).task;
  pass(29); await give("renew_task", { task_id: first.id }, "agent:a");
  pass(31);
  const second = (await give("next_task", {}, "agent:b")).task;
  assert.deepEqual([second.jobId, second.folder], [first.jobId, first.folder]);
  assert.notEqual(second.id, first.id);
  await assert.rejects(give("renew_task", { task_id: first.id }, "agent:a"), { message: `Task ${first.id} is expired and no longer current. Ask next_task for one.` });
});
```

Further tests, same file:
- `two workers of one agent hold different tasks`: `{ worker: "1" }` and `{ worker: "2" }` give different `jobId`s.
- `a skipped job's task is cancelled and a retried one is queued again`: after `skip_job`, `renew_task` is refused as `cancelled`.
- `a stopped run hands out nothing and refuses its tasks; resumed, the holder goes on`.
- `a reopened core hands the holder the same task`: close, `openCore` the same directory, `next_task` returns the same id.
- `an unreadable profile refuses the claim and leaves the task queued`: point `AUTOPILOT_PROFILE` elsewhere after sourcing; the refusal names the path; with it restored, the claim succeeds.

- [ ] **Step 2:** Run `node --test test/core-tasks.test.ts`. Expected: FAIL, `There is no command next_task.`
- [ ] **Step 3:** Implement the interfaces above; the orchestrator calls `expireTasks` in a transaction on every tick. Update `core-parity.test.ts`: MCP lists the agent-only commands too, HTTP and CLI list the rest; their refusals (`next_task` with `{ verbose: true }`, `renew_task` with `{ task_id: "task-9" }`) are checked on MCP only.
- [ ] **Step 4:** Run `npm run typecheck && node --test test/core-tasks.test.ts test/core-parity.test.ts test/core-boundary.test.ts test/core-sourcing.test.ts test/core-jobs.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): tailoring tasks under a lease`.

### Task 3: Tailoring commands and the report

**Files:**
- Modify: `src/core/tailoring.ts`, `src/core/task-commands.ts`, `src/tailoring/cv.ts`, `src/tailoring/tailor.ts` (move `BUILD_CHAIN` and the drafted rule into `cv.ts`), `test/core-parity.test.ts`, `docs/reference.md`, `CONTEXT.md`, `CHANGELOG.md`
- Test: `test/core-tasks.test.ts`, `test/core-tailoring.test.ts`

**Interfaces:**
- Consumes: `working`, `heldTask`, `holderOf`, `postingOfJob`.
- Produces in `cv.ts`: `BUILD_CHAIN`; `unfinished(runs: { command: CvCommand; exitCode: number }[]): string[]`, runs oldest first, returning today's `finish_draft` problem texts.
- CV program: `places.env["AUTOPILOT_CV_SCRIPT"] || CV_SCRIPT`, `process.execPath`, timeout 300 000 ms.
- Commands, all with `task_id` and `worker?`; inputs and outputs otherwise as the tools of the same name in `src/pipeline/tools/tailoring.ts`: `record_job_posting`, `run_cv`, `record_fit`, `build_application`, `propose_provisional`. `run_cv` and `build_application` are `working` commands; `build_application` renews the lease before each step.
- `report_task` input `{ task_id, worker?, outcome: "done" | "failed", reason? }`, output the job record. `done` is refused with `Job job-1 is not tailored yet: <problems>.`; `failed` without a reason with `A failed task needs a reason.` `done` advances to `tailored` with `produced: { folder, verdict, reason, missing, proposals }`; `failed` parks as `retrying` with the reason. The task is closed before the job moves. Event: `task_reported`.
- `FitError`, `ProvisionalError` and missing-file errors become `Refusal` with the same message.

- [ ] **Step 1: Write the failing test** `test/core-tailoring.test.ts`, over MCP with `startCore` (fake CV script from `test/fixtures/fake-cv.mjs`, library copied from `test/fixtures/resumes/library`, front matter and judgements as in `test/tailoring.test.ts`):

```ts
test("a test playing the agent takes a selected job to tailored through commands only", async (t) => {
  // start_run, wait for sourcing, then:
  const task = (await done(mcp, "next_task"))["task"];
  await done(mcp, "record_job_posting", { task_id: task.id, front_matter: FRONT_MATTER });
  assert.equal((await done(mcp, "run_cv", { task_id: task.id, command: "fit" }))["ok"], true);
  await done(mcp, "record_fit", { task_id: task.id, judgements: JUDGEMENTS, verdict: "apply", reason: "fits" });
  assert.equal((await done(mcp, "build_application", { task_id: task.id }))["ok"], true);
  const record = await done(mcp, "report_task", { task_id: task.id, outcome: "done" });
  assert.equal(record["progress"].state, "tailored");
  assert.equal(record["job"].status, "Drafting");
  assert.deepEqual(record["stages"].map((s: any) => s.stage), ["sourced", "scored", "selected", "checked_open", "tailored"]);
  assert.equal(record["stages"].at(-1).produced.folder, task.folder);
  assert.ok(record["events"].some((e: any) => e.kind === "task_reported" && e.who === `agent:${AGENT}`));
  assert.match((await mcp.give("report_task", { task_id: task.id, outcome: "done" })).refused!, /is done and no longer current/);
});
```

Further tests:
- `report done is refused until every check passed` (message lists `build has not run`).
- `report failed parks the job as retrying with the cause; retried, a new task goes on in the same folder`: `build_application` passes without recording the posting or fit again.
- `a provisional item is written for this application only`: `for_app` equals the folder name.
- `a leaf module's failure is a refusal`: a taken library id.
- In `core-tasks.test.ts`, `a job skipped while its build runs records nothing`: `AUTOPILOT_CV_SCRIPT` points at a script written by the test that sleeps 500 ms; skip during `run_cv`; the call is refused as `cancelled`.

- [ ] **Step 2:** Run both files. Expected: FAIL, `There is no command record_job_posting.`
- [ ] **Step 3:** Implement. Add the new commands' refusals to `core-parity.test.ts`. Add `Task` and `Lease` to `CONTEXT.md`, the eight commands to `docs/reference.md`, a line to `CHANGELOG.md`.
- [ ] **Step 4:** Run `npm run typecheck && node --test test/core-tailoring.test.ts test/core-tasks.test.ts test/core-parity.test.ts test/core-boundary.test.ts test/tailoring.test.ts test/settings-docs.test.ts`. Expected: PASS.
- [ ] **Step 5:** Commit `feat(core): tailor a selected job through commands`, push, and open a pull request to `rework` closing #187.
