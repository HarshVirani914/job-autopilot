// The commands an agent works its tasks with: asking for one, keeping it and reporting it, and
// the commands each stage brings, run only for the holder of a current task. Owns those rules at
// the command level; leases are the task module's, and the work is each stage's.

import { z } from "zod";

import { changing, working, type Command, type Places } from "./command.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change } from "./runs.ts";
import { postingOfJob, sourcingState } from "./sourcing-store.ts";
import { advance, jobRecord, park, recordShape, type JobRecord } from "./stages.ts";
import { claimTask, heldTask, holderOf, reportTask, type Task } from "./tasks.ts";
import { AGENT_STAGES, stageOf } from "./work/list.ts";
import type { AgentStage, Toolkit } from "./work/stage.ts";

/** How old a read of a posting may be and still count as fresh enough not to check it is open. */
const FRESH_MS = 6 * 3_600_000;

const worker = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,40}$/)
  .optional()
  .describe("Tells apart several workers of one agent; each holds its own task. Give the same one on every command of a task.");
const taskId = z.string().describe("The task, for example task-3.");

const onTask = { task_id: taskId, worker };
type OnTask = { task_id: string; worker?: string | undefined };

const held = (change: Change, input: OnTask): Task => heldTask(change, input.task_id, holderOf(change.who, input.worker));

// The tasks a slow command is working on, by data directory. Only the one service process takes
// agents' commands, so its memory is enough, and a restart leaves nothing busy.
const busy = new Map<string, string>();
const busyKey = (dataDir: string, task: Task): string => `${dataDir} ${task.id}`;

/** The held task of a command; refused while a slow command works on it. */
function free(change: Change, input: OnTask, dataDir: string): Task {
  const task = held(change, input);
  const running = busy.get(busyKey(dataDir, task));
  if (running) throw new Refusal(`Task ${task.id} is busy with ${running}. Wait for it to finish.`);
  return task;
}

/** The commands of a stage, each acting only on a task of its kind that the caller holds. */
function toolkit<U>(stage: AgentStage<U>): Toolkit<U> {
  const mine = (task: Task): Task => {
    if (task.kind !== stage.kind) throw new Refusal(`Task ${task.id} is a ${task.kind} task, not a ${stage.kind} task.`);
    return task;
  };
  return {
    quick: (c, act) =>
      changing({
        ...c,
        givenBy: "agent",
        input: z.strictObject({ ...c.input, ...onTask }),
        before: (places) => ({ user: stage.read(places), dataDir: places.dataDir }),
        handle: (change, input, before) => act(change, mine(free(change, input as OnTask, before.dataDir)), input as never, before.user),
      }),
    slow: (c, steps) =>
      working({
        ...c,
        givenBy: "agent",
        input: z.strictObject({ ...c.input, ...onTask }),
        start: (change, input, places: Places) => {
          const task = mine(free(change, input as OnTask, places.dataDir));
          const started = steps.start(change, task, stage.read(places), input as never);
          const key = busyKey(places.dataDir, task);
          busy.set(key, c.name);
          return { started, key };
        },
        // Freed here, so that a command that fails leaves the task usable; `finish` follows at once.
        work: ({ started, key }) => steps.work(started).finally(() => busy.delete(key)),
        finish: (change, input, _started, result) => {
          steps.record(change, held(change, input as OnTask), result);
          return result;
        },
      }),
  };
}

/** A job claimed for the first time is checked open before its work starts. */
function checkOpen(c: Change, task: Task): void {
  if (jobRecord(c.db, task.jobId).progress?.state !== "selected") return;
  const { posting } = postingOfJob(c.db, task.runId, task.jobId);
  const fresh = Date.parse(c.at) - Date.parse(posting.lastSeen) <= FRESH_MS;
  const why = fresh ? "the posting was read less than 6 hours earlier" : "the posting was read more than 6 hours earlier, and there is no open check yet";
  advance(c, task.jobId, "checked_open", { tookIn: { lastSeen: posting.lastSeen }, produced: { checked: false, why } });
}

/** Closes a task with its outcome: the job reaches the stage's next, or is parked as retrying with the reason. */
function report(c: Change, task: Task, outcome: "done" | "failed", reason: string | undefined): JobRecord {
  if (outcome === "failed") {
    if (reason === undefined) throw new Refusal("A failed task needs a reason.");
    reportTask(c, task, "failed", reason);
    park(c, task.jobId, "retrying", reason);
  } else {
    const stage = stageOf(task.kind);
    const produced = stage.finish(c, task);
    reportTask(c, task, "done", stage.reaches);
    advance(c, task.jobId, stage.reaches, { tookIn: { task: task.id }, produced });
  }
  return jobRecord(c.db, task.jobId);
}

const taskShape = z.strictObject({ id: z.string(), jobId: z.string(), expiresAt: z.string() });
const handedShape = z.union(AGENT_STAGES.map((s) => taskShape.extend({ kind: z.literal(s.kind), ...s.handed.shape })));

export const TASK_COMMANDS: readonly Command[] = [
  changing({
    name: "next_task",
    title: "Next task",
    description: [
      "Ask for your next task; you hold it under a lease of 30 minutes that every command on it renews. Asking again returns the task you hold. task is null when none waits: while sourcing is true, ask again later.",
      ...AGENT_STAGES.map((s) => s.how),
      "When the work is done, or cannot be, report_task.",
    ].join(" "),
    givenBy: "agent",
    input: z.strictObject({ worker }),
    output: z.strictObject({ task: handedShape.nullable(), sourcing: z.boolean() }),
    before: (places) => new Map(AGENT_STAGES.map((s) => [s.kind, s.read(places)])),
    handle: (change, input, user) => {
      const task = claimTask(change, holderOf(change.who, input.worker));
      const run = latestRun(change.db);
      const state = run ? sourcingState(change.db, run.id) : null;
      const sourcing = state === null || state === "sourcing";
      if (!task) return { task: null, sourcing };
      const handed = stageOf(task.kind).handOut(change, task, user.get(task.kind));
      checkOpen(change, task);
      const { id, kind, jobId, expiresAt } = task;
      return { task: { id, kind, jobId, expiresAt, ...handed }, sourcing };
    },
  }),
  changing({
    name: "renew_task",
    title: "Renew a task",
    description: "Renew the lease of a task you hold, when work on it takes long between commands.",
    givenBy: "agent",
    input: z.strictObject({ task_id: taskId, worker }),
    output: z.strictObject({ task_id: z.string(), expiresAt: z.string() }),
    handle: (change, input) => {
      const task = heldTask(change, input.task_id, holderOf(change.who, input.worker));
      return { task_id: task.id, expiresAt: task.expiresAt };
    },
  }),
  changing({
    name: "report_task",
    title: "Report a task",
    description:
      "Close your task. done is refused until the work is complete; the job then moves to the next stage (a tailor task: tailored). failed needs the reason; the job is set aside as retrying.",
    givenBy: "agent",
    input: z.strictObject({ ...onTask, outcome: z.enum(["done", "failed"]), reason: z.string().trim().min(1).max(500).optional().describe("Required with failed: why.") }),
    output: recordShape,
    before: (places: Places) => places.dataDir,
    handle: (change, input, dataDir) => report(change, free(change, input, dataDir), input.outcome, input.reason),
  }),
  ...AGENT_STAGES.flatMap((s) => s.commands(toolkit(s))),
];
