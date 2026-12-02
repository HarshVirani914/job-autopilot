// The core's way into tailoring: what a claimed task hands its agent, and the application
// folder and records of a job in a run. Owns the application table; the CV and letter work is
// the tailoring modules'.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { YAMLParseError } from "yaml";
import { z } from "zod";

import { dataPaths, type DataPaths } from "../config/data-dir.ts";
import { loadLogistics, type Logistics } from "../discovery/logistics.ts";
import { loadSkills, ProfileSkillsError } from "../discovery/scoring.ts";
import { Settings } from "../settings/store.ts";
import { folderName, frontMatterFor, writeJobPosting, type ParsedPosting } from "../tailoring/application.ts";
import { CV_SCRIPT, runCv, unfinished, type CvCommand, type CvResult, type CvRunner } from "../tailoring/cv.ts";
import { FitError, recordFit, type FitRecord, type Judgement, type Verdict } from "../tailoring/fit.ts";
import { intakeFor, type Intake } from "../tailoring/intake.ts";
import { appendItem, classify, loadLibrary, ProvisionalError, validate, type Classification, type ProposedItem } from "../tailoring/provisional.ts";
import { errorMessage } from "../util/error.ts";
import type { Places } from "./command.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import { findRun, type Change } from "./runs.ts";
import { postingOfJob } from "./sourcing-store.ts";
import { advance, jobRecord, park, type JobRecord } from "./stages.ts";
import { reportTask, type Task } from "./tasks.ts";

/** A build starts a browser, so one CV command may take this long. */
const CV_TIMEOUT_MS = 300_000;

/** How old a read of a posting may be and still count as fresh enough not to check it is open. */
const FRESH_MS = 6 * 3_600_000;

export interface Applying {
  paths: DataPaths;
  logistics: Logistics;
  runner: CvRunner;
}

/** The user data a tailoring command reads, as a run sees it; refused when the profile cannot be read. */
export function applyingPlaces(places: Places): Applying {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const paths = dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" });
    const runner: CvRunner = { dataDir: paths.dataDir, node: process.execPath, cvScript: env["AUTOPILOT_CV_SCRIPT"] || CV_SCRIPT, timeoutMs: CV_TIMEOUT_MS };
    return { paths, logistics: loadLogistics(paths.profilePath), runner };
  } catch (error) {
    throw new Refusal(errorMessage(error));
  } finally {
    settings.close();
  }
}

export const handedShape = z.strictObject({
  id: z.string(),
  kind: z.literal("tailor"),
  jobId: z.string(),
  expiresAt: z.string(),
  title: z.string(),
  company: z.string(),
  location: z.string(),
  url: z.string(),
  description: z.string(),
  score: z.number().nullable(),
  /** The application folder, relative to the user data directory. */
  folder: z.string(),
  sendDate: z.string(),
  startDate: z.string(),
});

const numbers = (t: Task): [run: number, job: number] => [Number(t.runId.slice(4)), Number(t.jobId.slice(4))];

/** The job's application folder in this run, made at the first claim. */
function folderOf(c: Change, task: Task, dataDir: string, company: string, title: string): string {
  const row = c.db.prepare("SELECT folder FROM core_applications WHERE run = ? AND job = ?").get(...numbers(task)) as { folder: string } | undefined;
  if (row) return row.folder;
  const applications = join(dataDir, "applications");
  const taken = new Set((c.db.prepare("SELECT folder FROM core_applications").all() as { folder: string }[]).map((r) => r.folder));
  const folder = folderName(company, title, applications, taken);
  mkdirSync(join(applications, folder), { recursive: true });
  c.db.prepare("INSERT INTO core_applications (run, job, folder) VALUES (?, ?, ?)").run(...numbers(task), folder);
  return folder;
}

/** Everything the agent needs for a task it claimed; a job claimed the first time moves to checked open. */
export function handOut(c: Change, task: Task, applying: Applying): z.infer<typeof handedShape> {
  const { posting, score } = postingOfJob(c.db, task.runId, task.jobId);
  const folder = folderOf(c, task, applying.paths.dataDir, posting.company, posting.title);
  const intake = intakeFor({ runStartedAt: findRun(c.db, task.runId).startedAt, logistics: applying.logistics, postingLanguage: "en", coverLetter: true, contact: null });
  if (jobRecord(c.db, task.jobId).progress?.state === "selected") {
    const fresh = Date.parse(c.at) - Date.parse(posting.lastSeen) <= FRESH_MS;
    const why = fresh ? "the posting was read less than 6 hours earlier" : "the posting was read more than 6 hours earlier, and there is no open check yet";
    advance(c, task.jobId, "checked_open", { tookIn: { lastSeen: posting.lastSeen }, produced: { checked: false, why } });
  }
  return {
    id: task.id,
    kind: "tailor",
    jobId: task.jobId,
    expiresAt: task.expiresAt,
    title: posting.title,
    company: posting.company,
    location: posting.location,
    url: posting.applyUrl,
    description: posting.description,
    score,
    folder: join("applications", folder),
    sendDate: intake.sendDate,
    startDate: intake.startDate,
  };
}

/** What tailoring recorded for a job in a run; it outlives a task, so a later attempt goes on from it. */
export interface Application {
  folder: string;
  frontMatter: Record<string, unknown> | null;
  fit: FitRecord | null;
  /** The CV command runs, oldest first. */
  commands: { command: CvCommand; exitCode: number }[];
  proposals: ({ id: string; kind: string } & Classification)[];
}

/** The application of a claimed task. */
export function applicationOf(c: Change, task: Task): Application {
  const row = c.db.prepare("SELECT * FROM core_applications WHERE run = ? AND job = ?").get(...numbers(task)) as Record<string, string | null>;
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
  c.db.prepare(`UPDATE core_applications SET ${column} = ? WHERE run = ? AND job = ?`).run(JSON.stringify(value), ...numbers(task));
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
export function recordPosting(c: Change, task: Task, applying: Applying, read: ParsedPosting, coverLetter: boolean): { path: string; frontMatter: Record<string, unknown>; intake: Intake } {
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
export function folderForCv(c: Change, task: Task): string {
  const application = applicationOf(c, task);
  if (!application.frontMatter) throw new Refusal(`Record the job posting of task ${task.id} first (record_job_posting).`);
  return application.folder;
}

export const runIn = (applying: Applying, folder: string, command: CvCommand): Promise<CvResult> => runCv(applying.runner, command, folder);

export function addCvRuns(c: Change, task: Task, runs: { command: CvCommand; exitCode: number }[]): void {
  const { commands } = applicationOf(c, task);
  keep(c, task, "commands", [...commands, ...runs.map(({ command, exitCode }) => ({ command, exitCode }))]);
}

/** Writes the agent's fit rows and verdict into fit.md; refused until fit has passed. */
export function recordFitRows(c: Change, task: Task, applying: Applying, input: { judgements: Judgement[]; verdict: Verdict; reason: string; fixFirst: string | null }): FitRecord {
  const application = applicationOf(c, task);
  if (application.commands.findLast((r) => r.command === "fit")?.exitCode !== 0) throw new Refusal(`Run fit for task ${task.id} until it passes before recording fit rows.`);
  const record = refusing(() => recordFit(join(applying.paths.dataDir, "applications", application.folder, "fit.md"), input));
  keep(c, task, "fit", record);
  return record;
}

/** Adds a sentence for this application to library/provisional.yml, classed critical or not. */
export function proposeItem(c: Change, task: Task, applying: Applying, item: ProposedItem, critical: boolean): Classification & { id: string; forApp: string; file: string } {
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

/** Closes a task with its outcome: the job becomes tailored, or is parked as retrying with the reason. */
export function report(c: Change, task: Task, outcome: "done" | "failed", reason: string | undefined): JobRecord {
  if (outcome === "failed") {
    if (reason === undefined) throw new Refusal("A failed task needs a reason.");
    reportTask(c, task, "failed", reason);
    park(c, task.jobId, "retrying", reason);
    return jobRecord(c.db, task.jobId);
  }
  const { folder, frontMatter, fit, commands, proposals } = applicationOf(c, task);
  const problems = [...(frontMatter ? [] : ["the job posting is not recorded"]), ...(fit ? [] : ["the fit rows and verdict are not recorded"]), ...unfinished(commands)];
  if (problems.length > 0 || !fit) throw new Refusal(`Job ${task.jobId} is not tailored yet: ${problems.join("; ")}.`);
  reportTask(c, task, "done", "tailored");
  advance(c, task.jobId, "tailored", { tookIn: { task: task.id }, produced: { folder: join("applications", folder), verdict: fit.verdict, reason: fit.reason, missing: fit.missing, proposals } });
  return jobRecord(c.db, task.jobId);
}
