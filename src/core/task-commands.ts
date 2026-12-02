// The commands an agent works its tasks with. Owns their names, inputs and outputs; the rules
// of tasks and leases and the tailoring work are in the modules a handler calls.

import { z } from "zod";

import { changing, type Command } from "./command.ts";
import { sourcingState } from "./sourcing-store.ts";
import { applyingPlaces, handedShape, handOut } from "./tailoring.ts";
import { claimTask, heldTask, holderOf } from "./tasks.ts";
import { latestRun } from "./runs.ts";

const worker = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,40}$/)
  .optional()
  .describe("Tells apart several workers of one agent; each holds its own task. Give the same one on every command of a task.");
const taskId = z.string().describe("The task, for example task-3.");

export const TASK_COMMANDS: readonly Command[] = [
  changing({
    name: "next_task",
    title: "Next task",
    description:
      "Ask for your next task; you hold it under a lease of 30 minutes that every command on it renews. Asking again returns the task you hold. task is null when none waits: while sourcing is true, ask again later. Tailor it with record_job_posting, run_cv fit, record_fit, build_application and, where the library lacks a sentence, propose_provisional; then report_task.",
    givenBy: "agent",
    input: z.strictObject({ worker }),
    output: z.strictObject({ task: handedShape.nullable(), sourcing: z.boolean() }),
    before: applyingPlaces,
    handle: (change, input, applying) => {
      const task = claimTask(change, holderOf(change.who, input.worker));
      const run = latestRun(change.db);
      const state = run ? sourcingState(change.db, run.id) : null;
      return { task: task ? handOut(change, task, applying) : null, sourcing: state === null || state === "sourcing" };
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
];
