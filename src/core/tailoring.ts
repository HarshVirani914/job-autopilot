// The core's way into tailoring: what a claimed task hands its agent, and the application
// folder and records of a job in a run. Owns the application table; the CV and letter work is
// the tailoring modules'.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { dataPaths, type DataPaths } from "../config/data-dir.ts";
import { loadLogistics, type Logistics } from "../discovery/logistics.ts";
import { Settings } from "../settings/store.ts";
import { folderName } from "../tailoring/application.ts";
import { intakeFor } from "../tailoring/intake.ts";
import { errorMessage } from "../util/error.ts";
import type { Places } from "./command.ts";
import { environmentOf } from "./preflight/preflight.ts";
import { Refusal } from "./refusal.ts";
import { findRun, type Change } from "./runs.ts";
import { postingOfJob } from "./sourcing-store.ts";
import { advance, jobRecord } from "./stages.ts";
import type { Task } from "./tasks.ts";

/** How old a read of a posting may be and still count as fresh enough not to check it is open. */
const FRESH_MS = 6 * 3_600_000;

export interface Applying {
  paths: DataPaths;
  logistics: Logistics;
}

/** The user data a tailoring command reads, as a run sees it; refused when the profile cannot be read. */
export function applyingPlaces(places: Places): Applying {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    const paths = dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" });
    return { paths, logistics: loadLogistics(paths.profilePath) };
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
