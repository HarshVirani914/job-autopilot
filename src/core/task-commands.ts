// The commands an agent works its tasks with. Owns their names, inputs and outputs; the rules
// of tasks and leases and the tailoring work are in the modules a handler calls.

import { z } from "zod";

import { JD_ENUMS } from "../tailoring/application.ts";
import { CV_COMMANDS, runChain, type CvCommand, type CvResult } from "../tailoring/cv.ts";
import { FIT_STATUSES, VERDICTS } from "../tailoring/fit.ts";
import { ITEM_KINDS } from "../tailoring/provisional.ts";
import { changing, working, type Command, type Places } from "./command.ts";
import { Refusal } from "./refusal.ts";
import { latestRun, type Change } from "./runs.ts";
import { sourcingState } from "./sourcing-store.ts";
import { recordShape } from "./stages.ts";
import { addCvRuns, applyingPlaces, folderForCv, handedShape, handOut, proposeItem, recordFitRows, recordPosting, report, runIn, type Applying } from "./tailoring.ts";
import { claimTask, heldTask, holderOf, type Task } from "./tasks.ts";

const worker = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,40}$/)
  .optional()
  .describe("Tells apart several workers of one agent; each holds its own task. Give the same one on every command of a task.");
const taskId = z.string().describe("The task, for example task-3.");

const contactShape = z
  .object({ name: z.string(), last_name: z.string().nullable(), gender: z.enum(["f", "m"]).nullable() })
  .nullable();

const intakeShape = z.object({
  cvLang: z.enum(["en", "de"]),
  coverLetter: z.boolean(),
  sendDate: z.string(),
  startDate: z.string(),
  contact: contactShape,
});

const postingOutput = z.strictObject({
  path: z.string(),
  frontMatter: z.record(z.string(), z.unknown()),
  intake: intakeShape,
});

const cvOutput = z.strictObject({
  command: z.enum(CV_COMMANDS),
  exitCode: z.number().int(),
  ok: z.boolean(),
  stdout: z.string(),
  stderr: z.string(),
  files: z.array(z.object({ path: z.string(), bytes: z.number().int(), written: z.boolean() })),
  truth: z
    .object({
      ok: z.boolean(),
      errors: z.array(z.string()),
      notes: z.array(z.string()),
      provisional: z.array(z.object({ id: z.string(), critical: z.boolean() })),
    })
    .nullable(),
});

const fitOutput = z.strictObject({
  verdict: z.enum(VERDICTS),
  reason: z.string(),
  fixFirst: z.string().nullable(),
  proposedVerdict: z.string().nullable(),
  mustHaves: z.array(
    z.object({ must: z.string(), status: z.string(), by: z.enum(["script", "agent"]), evidence: z.string().nullable() }),
  ),
  missing: z.array(z.string()),
});

const proposalOutput = z.strictObject({
  id: z.string(),
  forApp: z.string(),
  file: z.string(),
  critical: z.boolean(),
  reasons: z.array(z.string()),
});

const frontMatterInput = z.object({
  company: z.string().min(1).optional(),
  role: z.string().min(1).optional(),
  url: z.string().min(1).optional(),
  company_website: z.string().min(1).optional(),
  job_id: z.string().min(1).optional().describe("Kennziffer / job id from the posting."),
  city: z.string().describe("Where the work happens; empty when fully remote."),
  work_mode: z.enum(JD_ENUMS.workMode),
  role_type: z.enum(JD_ENUMS.roleType),
  internship_kind: z
    .enum(JD_ENUMS.internshipKind)
    .optional()
    .describe("Internships only: mandatory when the posting takes only a Pflichtpraktikum, voluntary, either, or unknown."),
  hours_per_week: z.number().nullable(),
  start: z.string().nullable().describe('"YYYY-MM-DD", "asap" or null.'),
  duration_months: z.number().nullable(),
  german_required: z.enum(JD_ENUMS.german),
  english_required: z.enum(JD_ENUMS.english),
  posting_language: z.enum(JD_ENUMS.language),
  address: z.string().min(1).optional().describe("Company address, only as the posting gives it."),
  must_haves: z.array(z.string().min(1)).describe("One requirement per item, in the posting's own words."),
  nice_to_haves: z.array(z.string().min(1)),
  responsibilities: z.array(z.string().min(1)),
  screener: z.object({ who: z.string().min(1), worries: z.array(z.string().min(1)) }),
  contact: z
    .object({ name: z.string().min(1), last_name: z.string().min(1).nullable(), gender: z.enum(["f", "m"]).nullable() })
    .nullable()
    .describe("The contact person the posting names; null when it names none."),
});

const itemInput = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lower-case letters, digits and hyphens"),
  kind: z.enum(ITEM_KINDS),
  story: z.string().min(1).optional().describe("Bullets: the story card the item belongs to, by name (techstaunch, as in library/bullets/techstaunch.yml); a source path such as stories/techstaunch.yml#what_i_did is taken as that name."),
  angles: z.array(z.string().min(1)).optional(),
  en: z.string().min(1).optional(),
  de: z.string().min(1).optional(),
  sources: z.array(z.string().min(1)).min(1).describe('Where each fact comes from, for example "stories/techstaunch.yml#what_i_did".'),
  place: z.enum(["opening", "after_story"]).optional(),
  after: z.string().min(1).optional(),
  basis: z.enum(["website", "jd"]).optional(),
});

const chainOutput = z.strictObject({
  ok: z.boolean(),
  failed: z.enum(CV_COMMANDS).nullable(),
  steps: z.array(z.strictObject({ command: z.enum(CV_COMMANDS), exitCode: z.number().int(), ok: z.boolean(), output: z.string() })),
  truth: cvOutput.shape.truth,
  written: z.array(z.string()),
});

const onTask = { task_id: taskId, worker };
type OnTask = { task_id: string; worker?: string | undefined };

const held = (change: Change, input: OnTask): Task => heldTask(change, input.task_id, holderOf(change.who, input.worker));

// The tasks with a CV command running, by data directory. Only the one service process takes
// agents' commands, so its memory is enough, and a restart leaves nothing busy.
const busy = new Map<string, string>();
const busyKey = (dataDir: string, task: Task): string => `${dataDir} ${task.id}`;

/** The held task of a command that works on its folder; refused while a CV command runs there. */
function free(change: Change, input: OnTask, dataDir: string): Task {
  const task = held(change, input);
  const running = busy.get(busyKey(dataDir, task));
  if (running) throw new Refusal(`Task ${task.id} is busy with ${running}. Wait for it to finish.`);
  return task;
}

/** A command on a task that reads the user's data; refused when the task is not the caller's and current. */
function onHeld<I extends z.ZodRawShape>(
  c: { name: string; title: string; description: string; input: I; output: z.ZodObject },
  act: (change: Change, task: Task, input: z.output<z.ZodObject<I>> & OnTask, applying: Applying) => object,
): Command {
  return changing({
    ...c,
    givenBy: "agent",
    input: z.strictObject({ ...c.input, ...onTask }),
    before: applyingPlaces,
    handle: (change, input, applying) => act(change, free(change, input as OnTask, applying.paths.dataDir), input as never, applying),
  });
}

/** A command that runs CV programs on a task's folder; their result is recorded only if the task is still the caller's. */
function onFolder<I extends z.ZodRawShape, R extends object>(
  c: { name: string; title: string; description: string; input: I; output: z.ZodObject },
  work: (applying: Applying, folder: string, input: z.output<z.ZodObject<I>>) => Promise<R>,
  runs: (result: R) => { command: CvCommand; exitCode: number }[],
): Command {
  return working({
    ...c,
    givenBy: "agent",
    input: z.strictObject({ ...c.input, ...onTask }),
    // The lease renewed here outlasts the longest chain of commands, each stopped at its timeout.
    start: (change, input, places: Places) => {
      const applying = applyingPlaces(places);
      const task = free(change, input as OnTask, applying.paths.dataDir);
      const folder = folderForCv(change, task);
      const key = busyKey(applying.paths.dataDir, task);
      busy.set(key, c.name);
      return { applying, folder, key, input: input as z.output<z.ZodObject<I>> };
    },
    // Freed here, so that a command that fails leaves the task usable; `finish` follows at once.
    work: ({ applying, folder, key, input }) => work(applying, folder, input).finally(() => busy.delete(key)),
    finish: (change, input, _started, result: R) => {
      addCvRuns(change, held(change, input as OnTask), runs(result));
      return result;
    },
  });
}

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
  onHeld(
    {
      name: "record_job_posting",
      title: "Record job posting",
      description:
        "Write the job's job_posting.md (the rules are the apply skill's job-posting reference): the front matter read from the posting, then the posting text verbatim. company, role and url default to the posting's. The intake answers are set by the pipeline. Writing it again replaces the file.",
      input: { front_matter: frontMatterInput, cover_letter: z.boolean().default(true).describe("false only when the application form accepts no cover letter.") },
      output: postingOutput,
    },
    (change, task, input, applying) => recordPosting(change, task, applying, input.front_matter, input.cover_letter),
  ),
  onFolder(
    {
      name: "run_cv",
      title: "Run a cv command",
      description:
        "Run one CV command (fit, select, check-truth, build or ats-check) on the task's application folder. Returns the exit code, what it printed, the folder's files and for check-truth its report. A non-zero exit is a result: fix the cause and run it again. Needs record_job_posting first.",
      input: { command: z.enum(CV_COMMANDS) },
      output: cvOutput,
    },
    (applying, folder, input) => runIn(applying, folder, input.command),
    (result: CvResult) => [result],
  ),
  onHeld(
    {
      name: "record_fit",
      title: "Record fit rows",
      description:
        'Complete fit.md after run_cv fit passed (the rules are the apply skill\'s fit verdict): decide every must-have row marked "needs judgement" as have, partially or missing, citing the story card field as evidence, and give the verdict with a one-line reason.',
      input: {
        judgements: z
          .array(
            z.strictObject({
              must: z.string().min(1).describe("The must-have exactly as fit.md lists it."),
              status: z.enum(FIT_STATUSES),
              evidence: z.string().min(1).optional().describe("For example stories/techstaunch.yml#what_i_did."),
              note: z.string().min(1).optional(),
            }),
          )
          .default([]),
        verdict: z.enum(VERDICTS),
        reason: z.string().min(1),
        fix_first: z.string().min(1).optional().describe("With verdict fix-first: exactly what to fix."),
      },
      output: fitOutput,
    },
    (change, task, input, applying) => recordFitRows(change, task, applying, { judgements: input.judgements, verdict: input.verdict, reason: input.reason, fixFirst: input.fix_first ?? null }),
  ),
  onFolder(
    {
      name: "build_application",
      title: "Build the application",
      description:
        "After record_fit: run select, check-truth, build and ats-check on the task's folder in that order, stopping at the first that fails. A failure is a result: fix the cause and call it again.",
      input: {},
      output: chainOutput,
    },
    async (applying, folder) => runChain((command) => runIn(applying, folder, command)),
    (result) => result.steps,
  ),
  onHeld(
    {
      name: "propose_provisional",
      title: "Propose a provisional item",
      description:
        "Add a new library sentence for this one application to library/provisional.yml, when the approved library has nothing that says what the posting asks and a story card or the profile backs every fact, number and skill in it (list each in sources). A critical item holds the job for the user. Run select again afterwards.",
      input: { item: itemInput, critical: z.boolean().default(false).describe("true holds the item for the user whatever the pipeline's classes say.") },
      output: proposalOutput,
    },
    (change, task, input, applying) => proposeItem(change, task, applying, input.item, input.critical),
  ),
  changing({
    name: "report_task",
    title: "Report a task",
    description:
      "Close your task. done needs the job posting and fit recorded and every cv command passed, in order; the job becomes tailored. failed needs the reason; the job is set aside as retrying.",
    givenBy: "agent",
    input: z.strictObject({ ...onTask, outcome: z.enum(["done", "failed"]), reason: z.string().trim().min(1).max(500).optional().describe("Required with failed: why.") }),
    output: recordShape,
    before: (places: Places) => places.dataDir,
    handle: (change, input, dataDir) => report(change, free(change, input, dataDir), input.outcome, input.reason),
  }),
];
