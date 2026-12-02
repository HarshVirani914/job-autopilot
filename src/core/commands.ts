// The command list: the only place a command is defined. The agent tools, the dashboard's
// HTTP API and the CLI are generated from it, so a command added here appears on all of
// them with the same inputs and refusals. Owns names, schemas and who may give each; the
// work is in the module a handler calls.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { eventShape, eventsOf } from "./events.ts";
import { addByHand, importOldStores, importShape, imports, jobShape, ledgerJob, ledgerJobs, reportShape } from "./ledger.ts";
import { preflightShape, refusalOf, runPreflight } from "./preflight/preflight.ts";
import { readRunHistory, readTracker, withTracker, type Reading } from "./old-stores.ts";
import { Refusal } from "./refusal.ts";
import { DROP_CAUSES, dropJob, handBackJob, jobRecord, recordShape, retryJob, skipJob } from "./stages.ts";
import { closeRun, findRun, latestRun, resumeRun, runShape, startRun, stopRun, type Change } from "./runs.ts";
import type { SourcingPlaces } from "./sourcing.ts";
import { OUTCOMES, postingEntries, postingEntryShape, retryFailedSourcing, sourcingOf, sourcingShape } from "./sourcing-store.ts";

/** Where the files a command reads outside the core's tables are. */
export type Places = SourcingPlaces;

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
  (
    | { changes: true; before?(places: Places, now: Date): unknown; handle(change: Change, input: never, before: never): object }
    | { changes: false; handle(db: DatabaseSync, input: never, places: Places, now: Date): object }
  );

const reason = z.string().trim().min(1).max(500).optional().describe("Why, kept in the event log.");
const runId = z.string().optional().describe("The run, for example run-3; without it, the open one.");
const oneRun = z.strictObject({ run: runShape });
const jobId = z.string().describe("The job, for example job-3.");
const oneJob = z.strictObject({ job_id: jobId, reason });

/** A command that changes state: its handler runs in one transaction and appends the event. */
function changing<I extends z.ZodObject, B = void>(
  c: Omit<Definition, "input"> & {
    input: I;
    /** Work done before the transaction opens, for what must not run inside it; its result reaches the handler. */
    before?(places: Places, now: Date): B;
    handle(change: Change, input: z.output<I>, before: B): object;
  },
): Command {
  return { ...c, changes: true };
}

/** A command that only reads. */
function reading<I extends z.ZodObject>(
  c: Omit<Definition, "input"> & { input: I; handle(db: DatabaseSync, input: z.output<I>, places: Places, now: Date): object },
): Command {
  return { ...c, changes: false };
}

/** A command that moves one job and answers with its record. */
function onJob(name: string, title: string, description: string, act: (change: Change, id: string) => void): Command {
  return changing({
    name,
    title,
    description,
    givenBy: "both",
    input: oneJob,
    output: recordShape,
    handle: (change, input) => {
      act(change, input.job_id);
      return jobRecord(change.db, input.job_id);
    },
  });
}

export const COMMANDS: readonly Command[] = [
  changing({
    name: "start_run",
    title: "Start run",
    description:
      "Start a new run, which then sources, scores and selects by itself; get_status shows how far it is. With dry_run true nothing is ever submitted. Refused while a run is running or stopped, and when a required preflight check fails. Portals that are not logged in are left out of the run.",
    givenBy: "both",
    input: z.strictObject({ dry_run: z.boolean().default(false), reason }),
    output: z.strictObject({ run: runShape, preflight: preflightShape }),
    before: runPreflight,
    handle: (change, input, preflight) => {
      // The run is started first, so that an open run is what a refusal names; a failed check rolls it back.
      const run = startRun(change, input.dry_run, preflight.leftOut);
      if (!preflight.ok) throw new Refusal(refusalOf(preflight));
      return { run, preflight };
    },
  }),
  reading({
    name: "preflight",
    title: "Preflight",
    description: "The checklist a run must pass before it starts: what is missing, what to do about it, and which portals would be left out.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ preflight: preflightShape }),
    handle: (_db, _input, places, now) => ({ preflight: runPreflight(places, now) }),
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
    description: "Resume a stopped run; sourcing goes on with the sources not read yet, and one that failed is tried again. A closed run is never resumed.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, reason }),
    output: oneRun,
    handle: (change, input) => {
      const run = resumeRun(change, input.run_id);
      retryFailedSourcing(change.db, run.id);
      return { run };
    },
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
    description: "The newest run, or null before the first, how far its sourcing is, and its events: who changed what, why and when.",
    givenBy: "both",
    input: z.strictObject({}),
    output: z.strictObject({ run: runShape.nullable(), sourcing: sourcingShape.nullable(), events: z.array(eventShape) }),
    handle: (db) => {
      const run = latestRun(db);
      return { run, sourcing: run ? sourcingOf(db, run.id) : null, events: run ? eventsOf(db, { kind: "run", id: run.id }) : [] };
    },
  }),
  reading({
    name: "list_postings",
    title: "A run's postings",
    description: "Every posting a run sourced and what became of it: filtered, known to the ledger, merged, scored, selected or left out, with the reason and the score.",
    givenBy: "both",
    input: z.strictObject({ run_id: runId, outcome: z.enum(OUTCOMES).optional().describe("Only postings with this outcome.") }),
    output: z.strictObject({ postings: z.array(postingEntryShape) }),
    handle: (db, input) => {
      const run = input.run_id === undefined ? latestRun(db) : findRun(db, input.run_id);
      return { postings: run ? postingEntries(db, run.id, input.outcome) : [] };
    },
  }),
  changing({
    name: "import_ledger",
    title: "Import into the ledger",
    description:
      "Take the tracker's rows and the history of earlier runs into the ledger, one entry per role. Safe to repeat. Reports the rows read and stored per store, and marks a store as replaced only when every row is stored.",
    givenBy: "both",
    input: z.strictObject({ reason }),
    output: z.strictObject({ sources: z.array(reportShape) }),
    before: (places): Reading[] => [readTracker(places.dataDir), readRunHistory(places.stateDb)],
    handle: (change, _input, readings) => ({ sources: importOldStores(change, readings) }),
  }),
  reading({
    name: "list_ledger",
    title: "List the ledger",
    description: "Every role the user has been in touch with, and where the import stands. With job_id, that entry and its events.",
    givenBy: "both",
    input: z.strictObject({ job_id: z.string().optional().describe("One entry, for example job-3.") }),
    output: z.strictObject({ jobs: z.array(jobShape), imports: z.array(importShape), events: z.array(eventShape) }),
    handle: (db, input) => {
      const jobs = input.job_id === undefined ? ledgerJobs(db) : [ledgerJob(db, input.job_id)];
      return { jobs, imports: imports(db), events: input.job_id === undefined ? [] : eventsOf(db, { kind: "job", id: input.job_id }) };
    },
  }),
  changing({
    name: "add_application",
    title: "Add an application",
    description: "Add an application the user made themselves, so that no run works on the role. Refused when the ledger already has it.",
    givenBy: "both",
    input: z.strictObject({
      company: z.string().trim().min(1).max(200),
      role: z.string().trim().min(1).max(200),
      url: z.string().trim().max(2000).default("").describe("The posting, when there is one."),
      status: z.enum(["Applied", "Interviewing", "Offer", "Rejected", "Withdrawn"]).default("Applied"),
      reason,
    }),
    output: z.strictObject({ job: jobShape }),
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => ({ job: addByHand(change, input) }),
  }),
  reading({
    name: "get_job",
    title: "A job's record",
    description: "One job: its ledger entry, where it stands, every stage it passed with what that took in and produced, and its events.",
    givenBy: "both",
    input: z.strictObject({ job_id: jobId }),
    output: recordShape,
    handle: (db, input) => jobRecord(db, input.job_id),
  }),
  onJob("skip_job", "Skip a job", "Pass on a job. It is not worked on again.", skipJob),
  onJob("retry_job", "Retry a job", "Send a retrying job on from the stage where it stopped.", retryJob),
  onJob("hand_back_job", "Hand a job back", "Give a job that needed the user back, to go on from the stage where it stopped. The reason is the note.", handBackJob),
  changing({
    name: "drop_job",
    title: "Drop a job",
    description:
      "End a job for a reason, which is required. With cause posting_closed the job is closed; with already_applied the ledger and the tracker have the role as Applied.",
    givenBy: "both",
    input: z.strictObject({ job_id: jobId, reason: reason.unwrap().describe("Why, kept on the job and in the event log."), cause: z.enum(DROP_CAUSES).default("other") }),
    output: recordShape,
    // The tracker creates its table, and takes in an old tracker.yml, on its own connection.
    before: (places) => withTracker(places.dataDir, () => undefined),
    handle: (change, input) => {
      dropJob(change, input.job_id, input.cause);
      return jobRecord(change.db, input.job_id);
    },
  }),
];
