// A stage an agent works: which jobs wait for it, what a task of it hands out, the commands the
// work is done with and when it is done. Owns the interface; each implementation is a file of its
// own, listed in list.ts and held to test/core-work.test.ts. Tasks, leases and job moves are not
// an implementation's business.

import type { z } from "zod";

import type { Command, Places } from "../command.ts";
import type { Change } from "../runs.ts";
import type { Stage } from "../stages.ts";
import type { Task } from "../tasks.ts";

interface Definition<I> {
  name: string;
  title: string;
  description: string;
  /** The inputs beyond the task and worker, which every task command takes. */
  input: I;
  output: z.ZodObject;
}

/** What a stage makes its commands with: each acts only for the holder of a current task. `U` is what the stage read of the user's data. */
export interface Toolkit<U> {
  /** A command done in one transaction. */
  quick<I extends z.ZodRawShape>(c: Definition<I>, act: (change: Change, task: Task, input: z.output<z.ZodObject<I>>, user: U) => object): Command;
  /** A command with slow work between two transactions; the task takes no other command meanwhile, and nothing is recorded if it is lost. */
  slow<I extends z.ZodRawShape, S, R extends object>(
    c: Definition<I>,
    steps: {
      start(change: Change, task: Task, user: U, input: z.output<z.ZodObject<I>>): S;
      work(started: S): Promise<R>;
      record(change: Change, task: Task, result: R): void;
    },
  ): Command;
}

export interface AgentStage<U = unknown> {
  /** The kind of its tasks. */
  kind: string;
  /** A job in one of these waits for this stage's work. */
  takes: readonly Stage[];
  /** Where a job goes when the work is reported done. */
  reaches: Stage;
  /** How to do the work, as the agent asking for a task is told. */
  how: string;
  /** What a task hands the agent beyond its id, job and lease. */
  handed: z.ZodObject;
  /** The user's data the work reads; refused when it cannot be read. */
  read(places: Places): U;
  handOut(change: Change, task: Task, user: U): Record<string, unknown>;
  /** What the finished work produced; refused until the work is done. */
  finish(change: Change, task: Task): Record<string, unknown>;
  commands(kit: Toolkit<U>): Command[];
}
