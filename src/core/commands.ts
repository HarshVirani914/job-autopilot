// The command list: the only place a command is defined. The agent tools, the dashboard's
// HTTP API and the CLI are generated from it, so a command added here appears on all of
// them with the same inputs and refusals. Owns names, schemas and who may give each; the
// work is in the module a handler calls.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { eventShape, eventsOf } from "./events.ts";
import { closeRun, latestRun, resumeRun, runShape, startRun, stopRun, type Change } from "./runs.ts";

/** The user's surfaces (dashboard, CLI), agents, or both. */
export type GivenBy = "user" | "agent" | "both";

interface Definition {
  name: string;
  title: string;
  description: string;
  givenBy: GivenBy;
  input: z.ZodObject;
  output: z.ZodObject;
}

export type Command = Definition &
  ({ changes: true; handle(change: Change, input: never): object } | { changes: false; handle(db: DatabaseSync, input: never): object });

const reason = z.string().trim().min(1).max(500).optional().describe("Why, kept in the event log.");
const runId = z.string().optional().describe("The run, for example run-3; without it, the open one.");
const oneRun = z.strictObject({ run: runShape });

/** A command that changes state: its handler runs in one transaction and appends the event. */
function changing<I extends z.ZodObject>(c: Omit<Definition, "input"> & { input: I; handle(change: Change, input: z.output<I>): object }): Command {
  return { ...c, changes: true };
}

/** A command that only reads. */
function reading<I extends z.ZodObject>(c: Omit<Definition, "input"> & { input: I; handle(db: DatabaseSync, input: z.output<I>): object }): Command {
  return { ...c, changes: false };
}

export const COMMANDS: readonly Command[] = [
  changing({
    name: "start_run",
    title: "Start run",
    description: "Start a new run. With dry_run true nothing is ever submitted. Refused while a run is running or stopped.",
    givenBy: "both",
    input: z.strictObject({ dry_run: z.boolean().default(false), reason }),
    output: oneRun,
    handle: (change, input) => ({ run: startRun(change, input.dry_run) }),
  }),
  changing({
    name: "stop_run",
    title: "Stop run",
    description: "Stop the running run. It can then be resumed or closed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => ({ run: stopRun(change, input.run_id) }),
  }),
  changing({
    name: "resume_run",
    title: "Resume run",
    description: "Resume a stopped run. A closed run is never resumed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => ({ run: resumeRun(change, input.run_id) }),
  }),
  changing({
    name: "close_run",
    title: "Close run",
    description: "Close a stopped run for good, so that it can never be resumed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => ({ run: closeRun(change, input.run_id) }),
  }),
  reading({
    name: "get_status",
    title: "Run status",
    description: "The newest run, or null before the first, with its events: who changed what, why and when.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ run: runShape.nullable(), events: z.array(eventShape) }),
    handle: (db) => {
      const run = latestRun(db);
      return { run, events: run ? eventsOf(db, { kind: "run", id: run.id }) : [] };
    },
  }),
];
