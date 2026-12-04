// The commands an agent works its tasks with: asking for one, waiting, keeping it and reporting it, and
// the commands each stage brings, run only for the holder of a current task. Owns those rules at
// the command level; leases are the task module's, and the work is each stage's.

import { applyOrigins } from "../applying/runbook.ts";
import { siteOfUrl } from "../boards/sites.ts";
import { Settings } from "../settings/store.ts";
import { boardsHeld, boardsOf, jobsHeldByBoards, useBoard, waitingJobShape } from "./boards.ts";
import { setTimeout as sleep } from "node:timers/promises";

import { z } from "zod";

import { checkContext } from "./causes.ts";
import { changing, working, type Command, type Places } from "./command.ts";
import { isolated } from "./db.ts";
import { failJob } from "./failure.ts";
import { withTracker } from "./old-stores.ts";
import type { CheckContext } from "./preflight/check.ts";
import { handRead, PORTAL_COMMANDS, portalPlaces, READ_HOW, readHandedShape } from "./portal-commands.ts";
import { claimRead } from "./portal-reads.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change } from "./runs.ts";
import { sourcingState } from "./sourcing-store.ts";
import { advance, backToStaged, dropJob, jobRecord, park, recordShape, type JobRecord } from "./stages.ts";
import { claimTask, heldTask, holderOf, reportTask, syncTask, type Task } from "./tasks.ts";
import { AGENT_STAGES, stageOf } from "./work/list.ts";
import type { AgentStage, Toolkit } from "./work/stage.ts";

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
          return (steps.record(change, held(change, input as OnTask), result) ?? result) as typeof result;
        },
      }),
  };
}

// Following a job and applying to it both open pages on a job board, so the command belongs to
// neither stage.
const openBoardPage = changing({
  name: "open_board_page",
  title: "Open a job board page",
  description:
    "Call before every page you open on a job board, while following a job or applying to it: it counts the page against the board's cap and pacing, and the browser refuses a page opened without it. A page elsewhere needs no call and counts nothing.",
  givenBy: "agent",
  input: z.strictObject({ url: z.string().min(1), ...onTask }),
  output: z.strictObject({ site: z.string().nullable() }),
  before: (places) => ({ dataDir: places.dataDir, boards: boardsOf(places), origins: originsOf(places) }),
  handle: (change, input, before) => {
    const task = free(change, input, before.dataDir);
    if (task.kind !== "route" && task.kind !== "apply") throw new Refusal(`Task ${task.id} is a ${task.kind} task, which opens no job board page.`);
    const site = siteOfUrl(input.url, before.origins);
    if (site) useBoard(before.boards, change.at, site, "view");
    return { site };
  },
});

/** Where the job boards are, which the settings or the environment may move. */
function originsOf(places: Places): ReturnType<typeof applyOrigins> {
  const settings = Settings.open(places.dataDir);
  try {
    return applyOrigins(environmentOf(places, settings));
  } finally {
    settings.close();
  }
}

const OUTCOMES = ["done", "failed", "needs_you", "closed"] as const;

/** Closes a task with its outcome and moves its job accordingly. */
function report(c: Change, task: Task, outcome: (typeof OUTCOMES)[number], reason: string | undefined, context: CheckContext): JobRecord {
  const stage = stageOf(task.kind);
  if (outcome === "done") {
    const { produced, back } = stage.finish(c, task);
    reportTask(c, task, "done", back ?? stage.reaches);
    if (stage.keeps) syncTask(c, task.jobId);
    else if (back === undefined) advance(c, task.jobId, stage.reaches, { tookIn: { task: task.id }, produced });
    else backToStaged({ ...c, reason: back }, task.jobId);
    return jobRecord(c.db, task.jobId);
  }
  if (reason === undefined) throw new Refusal(outcome === "failed" ? "A failed task needs a reason." : `A task reported ${outcome} needs a reason.`);
  const ask = stage.mustAsk?.(c.db, task.jobId) ?? null;
  if (outcome === "closed" && ask) throw new Refusal(`Job ${task.jobId} cannot be reported closed. ${ask}.`);
  reportTask(c, task, "failed", reason);
  if (outcome === "closed") dropJob(c, task.jobId, "posting_closed");
  else if (outcome === "needs_you" || ask) park(c, task.jobId, "needs_you", ask ? `${ask}. ${reason}` : reason);
  else failJob(c, task.jobId, reason, context);
  return jobRecord(c.db, task.jobId);
}

/** Parks the job of a task that could not even be handed out, as a failed report would. */
function unhandable(c: Change, task: Task, failure: string, context: CheckContext): null {
  const reason = `the task could not be handed out: ${failure}`;
  const stage = stageOf(task.kind);
  const ask = stage.mustAsk?.(c.db, task.jobId) ?? null;
  reportTask(c, task, "failed", reason);
  if (ask) park(c, task.jobId, "needs_you", `${ask}. ${reason}`);
  else failJob({ ...c, who: "pipeline" }, task.jobId, reason, context);
  return null;
}

/** The next task as it is handed to the agent; a job whose task cannot be handed out is parked and the next one taken. */
function handNext(c: Change, holder: string, user: ReadonlyMap<string, unknown>, context: CheckContext, held: ReturnType<typeof boardsHeld>): object | null {
  for (;;) {
    const task = claimTask(c, holder, held);
    if (!task) return null;
    const handed = isolated(
      c.db,
      () => {
        const stage = stageOf(task.kind);
        if (stage.claimedAs && jobRecord(c.db, task.jobId).progress?.state !== stage.claimedAs) advance(c, task.jobId, stage.claimedAs, { tookIn: { task: task.id }, produced: {} });
        const { id, kind, jobId, expiresAt } = task;
        return { id, kind, jobId, expiresAt, ...stage.handOut(c, task, user.get(task.kind)) };
      },
      (failure) => unhandable(c, task, failure, context),
    );
    if (handed) return handed;
  }
}

const taskShape = z.strictObject({ id: z.string(), jobId: z.string(), expiresAt: z.string() });
const handedShape = z.union(AGENT_STAGES.map((s) => taskShape.extend({ kind: z.literal(s.kind), ...s.handed.shape })));

export const TASK_COMMANDS: readonly Command[] = [
  changing({
    name: "next_task",
    title: "Next task",
    description: [
      "Ask for your next task; you hold it under a lease of 30 minutes that every command on it renews. Asking again returns the task you hold. task is null when none waits: while sourcing is true, ask again later.",
      "waiting lists the jobs a job board's stop or cap holds back, with until when: do not wait for them, name them in your report.",
      ...AGENT_STAGES.map((s) => s.how),
      READ_HOW,
      "When the work of a job task is done, or cannot be, report_task. While paused is set the model is unreachable and no task is handed out: ask again later.",
    ].join(" "),
    givenBy: "agent",
    input: z.strictObject({ worker }),
    output: z.strictObject({ task: z.union([handedShape, readHandedShape]).nullable(), sourcing: z.boolean(), paused: z.string().nullable(), waiting: z.array(waitingJobShape) }),
    before: (places, now) => ({ user: new Map(AGENT_STAGES.map((s) => [s.kind, s.read(places)])), context: checkContext(places, now), portals: () => portalPlaces(places), boards: boardsOf(places) }),
    handle: (change, input, before) => {
      const holder = holderOf(change.who, input.worker);
      // Portals first: the batch's shares wait on what they give.
      const read = claimRead(change, holder);
      const task = read ? handRead(read, before.portals()) : handNext(change, holder, before.user, before.context, boardsHeld(before.boards, change.at));
      const run = latestRun(change.db);
      const state = run ? sourcingState(change.db, run.id) : null;
      return { task, sourcing: state === null || state === "sourcing", paused: run?.paused ?? null, waiting: jobsHeldByBoards(change.db, before.boards, change.at) };
    },
  }),
  working({
    name: "wait",
    title: "Wait",
    description: "Do nothing for a while, then answer: for when next_task has no task for you yet. An agent has no other way to let time pass.",
    givenBy: "agent",
    input: z.strictObject({ seconds: z.number().int().min(1).max(60) }),
    output: z.strictObject({ waited: z.number().int() }),
    start: (_change, input) => input.seconds,
    work: async (seconds) => {
      await sleep(seconds * 1000);
      return seconds;
    },
    finish: (_change, _input, _started, waited) => ({ waited }),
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
      "Close your task. done is refused until the work is complete; the job then moves to the next stage (a tailor task: tailored, an apply task: applied). Every other outcome needs the reason: failed sets the job aside, to be tried again a few times and then left waiting with your reason, needs_you hands it to the user, closed drops it because the posting takes no more applications.",
    givenBy: "agent",
    input: z.strictObject({ ...onTask, outcome: z.enum(OUTCOMES), reason: z.string().trim().min(1).max(500).optional().describe("Required unless done: why.") }),
    output: recordShape,
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places: Places, now: Date) => {
      withTracker(places.dataDir, () => undefined);
      return { dataDir: places.dataDir, context: checkContext(places, now) };
    },
    handle: (change, input, before) => report(change, free(change, input, before.dataDir), input.outcome, input.reason, before.context),
  }),
  ...PORTAL_COMMANDS,
  openBoardPage,
  ...AGENT_STAGES.flatMap((s) => s.commands(toolkit(s))),
];
