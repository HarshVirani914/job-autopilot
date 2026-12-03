// Tailoring as a stage an agent works: what its task hands out, the commands that write a job's
// application folder, and when it is tailored. Owns the application table, and is the core's
// only way into the tailoring modules, which do the CV and letter work.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { YAMLParseError } from "yaml";
import { z } from "zod";

import { dataPaths, type DataPaths } from "../../config/data-dir.ts";
import { activeDealbreakers, DEALBREAKER_WORDS, DEALBREAKERS, type Dealbreaker } from "../../discovery/filters.ts";
import { loadLogistics, type Logistics } from "../../discovery/logistics.ts";
import { loadSkills, ProfileSkillsError } from "../../discovery/scoring.ts";
import { loadSearch, type SearchConfig } from "../../discovery/search.ts";
import { Settings } from "../../settings/store.ts";
import { folderName, frontMatterFor, JD_ENUMS, writeJobPosting, type ParsedPosting } from "../../tailoring/application.ts";
import { CV_COMMANDS, CV_SCRIPT, runChain, runCv, unfinished, type ChainResult, type CvCommand, type CvResult, type CvRunner } from "../../tailoring/cv.ts";
import { FIT_STATUSES, FitError, recordFit, VERDICTS, type FitRecord, type Judgement, type Verdict } from "../../tailoring/fit.ts";
import { intakeFor, type Intake } from "../../tailoring/intake.ts";
import { readLetter, writeLetter, type Paragraph } from "../../tailoring/letter.ts";
import { appendItem, classify, ITEM_KINDS, loadLibrary, ProvisionalError, validate, type Classification, type ProposedItem } from "../../tailoring/provisional.ts";
import { errorMessage } from "../../util/error.ts";
import type { Places } from "../command.ts";
import { environmentOf } from "../preflight/preflight.ts";
import { Refusal } from "../refusal.ts";
import { findRun, type Change } from "../runs.ts";
import { postingOfJob } from "../sourcing-store.ts";
import type { Task } from "../tasks.ts";
import type { AgentStage } from "./stage.ts";

/** A build starts a browser, so one CV command may take this long. */
const CV_TIMEOUT_MS = 300_000;

export interface Applying {
  /** Where a job's staged uploads are made. */
  stagingDir: string;
  paths: DataPaths;
  logistics: Logistics;
  search: SearchConfig;
  runner: CvRunner;
}

/** The user data a tailoring command reads, as a run sees it; refused when the profile cannot be read. */
export function applyingPlaces(places: Places): Applying {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const paths = dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" });
    const runner: CvRunner = { dataDir: paths.dataDir, node: process.execPath, cvScript: env["AUTOPILOT_CV_SCRIPT"] || CV_SCRIPT, timeoutMs: CV_TIMEOUT_MS };
    return { paths, logistics: loadLogistics(paths.profilePath), search: loadSearch(settings), runner, stagingDir: env["AUTOPILOT_STAGING"] || "runs/staging" };
  } catch (error) {
    throw new Refusal(errorMessage(error));
  } finally {
    settings.close();
  }
}

const handed = z.strictObject({
  title: z.string(),
  company: z.string(),
  location: z.string(),
  url: z.string(),
  description: z.string(),
  score: z.number().nullable(),
  /** The dealbreakers the user has set, which alone let a fit check skip a job by itself. */
  dealbreakers: z.array(z.enum(DEALBREAKERS)),
  /** The application folder, relative to the user data directory. */
  folder: z.string(),
  sendDate: z.string(),
  startDate: z.string(),
});

const numbers = (t: Task): [run: number, job: number] => [Number(t.runId.slice(4)), Number(t.jobId.slice(4))];

/** The job's application folder in this run, made at the first claim. */
function folderOf(c: Change, task: Task, dataDir: string, company: string, title: string): string {
  const row = c.db.prepare("SELECT folder FROM core_applications WHERE job = ?").get(numbers(task)[1]) as { folder: string } | undefined;
  if (row) return row.folder;
  const applications = join(dataDir, "applications");
  const taken = new Set((c.db.prepare("SELECT folder FROM core_applications").all() as { folder: string }[]).map((r) => r.folder));
  const folder = folderName(company, title, applications, taken);
  mkdirSync(join(applications, folder), { recursive: true });
  c.db.prepare("INSERT INTO core_applications (run, job, folder) VALUES (?, ?, ?)").run(...numbers(task), folder);
  return folder;
}

/** A fit record as the core keeps it, with the dealbreaker a skip named. */
export type Fit = FitRecord & { dealbreaker?: Dealbreaker | null };

/** What tailoring recorded for a job; it outlives a task and a run, so a later attempt goes on from it. */
export interface Application {
  folder: string;
  frontMatter: Record<string, unknown> | null;
  fit: Fit | null;
  /** The CV command runs, oldest first. */
  commands: { command: CvCommand; exitCode: number; truth?: CvResult["truth"] }[];
  proposals: ({ id: string; kind: string } & Classification)[];
}

/** What tailoring recorded for a job; one record per job, whichever runs worked on it. Null before the first claim. */
export function applicationFor(db: DatabaseSync, jobId: string): Application | null {
  const row = db.prepare("SELECT * FROM core_applications WHERE job = ?").get(Number(jobId.slice(4))) as Record<string, string | null> | undefined;
  return row ? applicationFrom(row) : null;
}

/** The application of a claimed task. */
function applicationOf(c: Change, task: Task): Application {
  return applicationFrom(c.db.prepare("SELECT * FROM core_applications WHERE job = ?").get(numbers(task)[1]) as Record<string, string | null>);
}

function applicationFrom(row: Record<string, string | null>): Application {
  const parsed = <T>(value: string | null | undefined): T | null => (value ? (JSON.parse(value) as T) : null);
  return {
    folder: row["folder"] as string,
    frontMatter: parsed(row["front_matter"]),
    fit: parsed(row["fit"]),
    commands: parsed(row["commands"]) ?? [],
    proposals: parsed(row["proposals"]) ?? [],
  };
}

function keep(c: Change, task: Task, column: "front_matter" | "intake" | "fit" | "commands" | "proposals", value: unknown): void {
  c.db.prepare(`UPDATE core_applications SET ${column} = ? WHERE job = ?`).run(JSON.stringify(value), numbers(task)[1]);
}

/** A leaf module's complaint about the user's files or the agent's input is a refusal with its words, not a failure of the service. */
function refusing<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof FitError || error instanceof ProvisionalError || error instanceof ProfileSkillsError || error instanceof YAMLParseError || (error as NodeJS.ErrnoException).code === "ENOENT") throw new Refusal(errorMessage(error));
    throw error;
  }
}

/** Writes job_posting.md from the agent's reading of the posting, with the intake answers defaulted. */
function recordPosting(c: Change, task: Task, applying: Applying, read: ParsedPosting, coverLetter: boolean): { path: string; frontMatter: Record<string, unknown>; intake: Intake } {
  const { posting } = postingOfJob(c.db, task.runId, task.jobId);
  const { folder } = applicationOf(c, task);
  const intake = intakeFor({ runStartedAt: findRun(c.db, task.runId).startedAt, logistics: applying.logistics, postingLanguage: read.posting_language, coverLetter, contact: read.contact });
  const frontMatter = frontMatterFor(posting, read, intake);
  writeJobPosting(join(applying.paths.dataDir, "applications", folder), frontMatter, posting);
  keep(c, task, "front_matter", frontMatter);
  keep(c, task, "intake", intake);
  return { path: join("applications", folder, "job_posting.md"), frontMatter, intake };
}

/** The folder a CV command is to run on; refused before the job posting is recorded. */
function folderForCv(c: Change, task: Task): string {
  const application = applicationOf(c, task);
  if (!application.frontMatter) throw new Refusal(`Record the job posting of task ${task.id} first (record_job_posting).`);
  return application.folder;
}

const runIn = (applying: Applying, folder: string, command: CvCommand): Promise<CvResult> => runCv(applying.runner, command, folder);

const addCvRuns = (c: Change, task: Task, runs: { command: CvCommand; exitCode: number }[], truth: CvResult["truth"]): void => recordCvRuns(c.db, task.jobId, runs, truth);

export type { CvCommand, CvResult };

/** The letter's paragraphs of an application folder, or null without a letter; throws when it cannot be read. */
export const letterIn = (applying: Applying, folder: string): Paragraph[] | null => readLetter(applying.paths.dataDir, folder);

/** Rewrites paragraphs of an application folder's letter; throws when it cannot be. */
export const rewriteLetter = (applying: Applying, folder: string, changes: { index: number; text: string }[]): void => writeLetter(applying.paths.dataDir, folder, changes);

/** Runs one CV command on an application folder, outside any task. */
export const checkFolderWith = (applying: Applying, folder: string, command: CvCommand): Promise<CvResult> => runIn(applying, folder, command);

/** Adds CV command runs to what a job's tailoring recorded, which the gate reads. */
export function recordCvRuns(db: DatabaseSync, jobId: string, runs: { command: CvCommand; exitCode: number }[], truth: CvResult["truth"]): void {
  const commands = [...(applicationFor(db, jobId)?.commands ?? []), ...runs.map(({ command, exitCode }) => ({ command, exitCode, ...(command === "check-truth" ? { truth } : {}) }))];
  db.prepare("UPDATE core_applications SET commands = ? WHERE job = ?").run(JSON.stringify(commands), Number(jobId.slice(4)));
}

/** Writes the agent's fit rows and verdict into fit.md; refused until fit has passed. */
function recordFitRows(c: Change, task: Task, applying: Applying, input: { judgements: Judgement[]; verdict: Verdict; reason: string; fixFirst: string | null; dealbreaker: Dealbreaker | null }): Fit {
  const { dealbreaker } = input;
  if (dealbreaker && input.verdict !== "skip") throw new Refusal("Only a skip names a dealbreaker.");
  if (dealbreaker && !activeDealbreakers(applying.search).includes(dealbreaker)) throw new Refusal(`${DEALBREAKER_WORDS[dealbreaker]} is not one of the user's dealbreakers. Skip without naming one, and the user is asked.`);
  const application = applicationOf(c, task);
  if (application.commands.findLast((r) => r.command === "fit")?.exitCode !== 0) throw new Refusal(`Run fit for task ${task.id} until it passes before recording fit rows.`);
  const record: Fit = { ...refusing(() => recordFit(join(applying.paths.dataDir, "applications", application.folder, "fit.md"), input)), dealbreaker };
  keep(c, task, "fit", record);
  return record;
}

/** Adds a sentence for this application to library/provisional.yml, classed critical or not. */
function proposeItem(c: Change, task: Task, applying: Applying, item: ProposedItem, critical: boolean): Classification & { id: string; forApp: string; file: string } {
  const application = applicationOf(c, task);
  const { posting } = postingOfJob(c.db, task.runId, task.jobId);
  const libraryDir = join(applying.paths.dataDir, "library");
  // The caller's write lock keeps two agents from writing provisional.yml at once.
  const classed = refusing(() => {
    const library = loadLibrary(libraryDir);
    validate(item, library);
    const classification = classify(item, { library, skills: loadSkills(applying.paths.profilePath), company: posting.company, agentCritical: critical });
    appendItem(join(libraryDir, "provisional.yml"), item, { forApp: application.folder, critical: classification.critical, proposed: c.at.slice(0, 10) });
    return classification;
  });
  keep(c, task, "proposals", [...application.proposals, { id: item.id, kind: item.kind, ...classed }]);
  return { id: item.id, forApp: application.folder, file: join("library", "provisional.yml"), ...classed };
}

function handOut(c: Change, task: Task, applying: Applying): z.infer<typeof handed> {
  const { posting, score } = postingOfJob(c.db, task.runId, task.jobId);
  const folder = folderOf(c, task, applying.paths.dataDir, posting.company, posting.title);
  const intake = intakeFor({ runStartedAt: findRun(c.db, task.runId).startedAt, logistics: applying.logistics, postingLanguage: "en", coverLetter: true, contact: null });
  return {
    title: posting.title,
    company: posting.company,
    location: posting.location,
    url: posting.applyUrl,
    description: posting.description,
    score,
    dealbreakers: activeDealbreakers(applying.search),
    folder: join("applications", folder),
    sendDate: intake.sendDate,
    startDate: intake.startDate,
  };
}

/** What tailoring produced; refused until the posting, the fit and every CV command are there. */
function finish(c: Change, task: Task): { produced: Record<string, unknown> } {
  const { folder, frontMatter, fit, commands, proposals } = applicationOf(c, task);
  const problems = [...(frontMatter ? [] : ["the job posting is not recorded"]), ...(fit ? [] : ["the fit rows and verdict are not recorded"]), ...(fit?.dealbreaker ? [] : unfinished(commands))];
  if (problems.length > 0 || !fit) throw new Refusal(`Job ${task.jobId} is not tailored yet: ${problems.join("; ")}.`);
  return { produced: { folder: join("applications", folder), verdict: fit.verdict, reason: fit.reason, missing: fit.missing, dealbreaker: fit.dealbreaker ?? null, proposals } };
}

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
  dealbreaker: z.enum(DEALBREAKERS).nullable(),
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

export const tailor: AgentStage<Applying> = {
  kind: "tailor",
  takes: ["checked_open"],
  reaches: "tailored",
  needsOpen: true,
  how: "Tailor it with record_job_posting, run_cv fit, record_fit, build_application and, where the library lacks a sentence, propose_provisional.",
  handed,
  read: applyingPlaces,
  handOut,
  finish,
  commands: (kit) => [
  kit.quick(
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
  kit.slow(
    {
      name: "run_cv",
      title: "Run a cv command",
      description:
        "Run one CV command (fit, select, check-truth, build or ats-check) on the task's application folder. Returns the exit code, what it printed, the folder's files and for check-truth its report. A non-zero exit is a result: fix the cause and run it again. Needs record_job_posting first.",
      input: { command: z.enum(CV_COMMANDS) },
      output: cvOutput,
    },
    {
      start: (change, task, applying, input) => ({ applying, folder: folderForCv(change, task), command: input.command }),
      work: ({ applying, folder, command }) => runIn(applying, folder, command),
      record: (change, task, result: CvResult) => addCvRuns(change, task, [result], result.truth),
    },
  ),
  kit.quick(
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
        dealbreaker: z.enum(DEALBREAKERS).optional().describe("With verdict skip: the dealbreaker the posting breaks, one of those the task names. The job is then skipped and needs no build. A skip without one is put to the user."),
      },
      output: fitOutput,
    },
    (change, task, input, applying) => recordFitRows(change, task, applying, { judgements: input.judgements, verdict: input.verdict, reason: input.reason, fixFirst: input.fix_first ?? null, dealbreaker: input.dealbreaker ?? null }),
  ),
  kit.slow(
    {
      name: "build_application",
      title: "Build the application",
      description:
        "After record_fit: run select, check-truth, build and ats-check on the task's folder in that order, stopping at the first that fails. A failure is a result: fix the cause and call it again.",
      input: {},
      output: chainOutput,
    },
    {
      start: (change, task, applying) => ({ applying, folder: folderForCv(change, task) }),
      // The lease renewed at the start outlasts the whole chain, each command stopped at its timeout.
      work: ({ applying, folder }) => runChain((command) => runIn(applying, folder, command)),
      record: (change, task, result: ChainResult) => addCvRuns(change, task, result.steps, result.truth),
    },
  ),
  kit.quick(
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
  ],
};
