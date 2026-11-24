// Writes a queued application to Harsh's tracker through the Resumes tracker script
// (spec user story 63: the tracker is changed only through that script), called as a
// black box: `node cv/tracker.mjs add …` and `note …` from the Resumes root.

import { spawnSync } from "node:child_process";
import { join } from "node:path";

export interface TrackerScript {
  /** The Resumes repository, whose cv/tracker.mjs writes applications/tracker.yml. */
  resumesDir: string;
  node: string;
  timeoutMs: number;
}

export interface QueuedApplication {
  company: string;
  role: string;
  /** Relative to the Resumes root, for example applications/Acme_AIIntern. */
  folder: string;
  url: string | null;
  verdict: string | null;
  /** Why the job is held for Harsh, or what was sent; saved as the row's note. */
  note: string;
}

/** The tracker statuses the autopilot writes. */
export type AutopilotStatus = "Queued" | "NeedsYou" | "Submitted";

/**
 * Adds (or updates) the application's row as Queued with channel autopilot and saves
 * the note. Returns null when both calls passed, otherwise what went wrong. Both calls
 * can be repeated: add updates the row with the same company and role.
 */
export function writeQueued(script: TrackerScript, app: QueuedApplication): string | null {
  return writeApplication(script, app, "Queued");
}

/** As writeQueued, with the given status: NeedsYou for a flagged job, Submitted for a sent one. */
export function writeApplication(script: TrackerScript, app: QueuedApplication, status: AutopilotStatus): string | null {
  // tracker.mjs reads a value starting with "--" as the next flag, and an empty one as
  // no value; neither occurs in the fields written here except an empty url or verdict.
  const add = ["add", "--company", app.company, "--role", app.role, "--folder", app.folder];
  if (app.url) add.push("--url", app.url);
  add.push("--status", status);
  if (app.verdict) add.push("--verdict", app.verdict);
  add.push("--channel", "autopilot");
  for (const args of [add, ["note", app.folder, app.note]]) {
    const r = spawnSync(script.node, [join("cv", "tracker.mjs"), ...args], {
      cwd: script.resumesDir,
      encoding: "utf8",
      timeout: script.timeoutMs,
    });
    if (r.error) return `tracker ${args[0]}: ${r.error.message}`;
    if (r.status !== 0) {
      const output = (r.stderr || r.stdout || "").trim();
      return `tracker ${args[0]} exited with ${r.status ?? r.signal}${output ? `: ${output}` : ""}`;
    }
  }
  return null;
}

/** The tracker statuses a reply from the employer sets. */
export type ReplyStatus = "Rejected" | "Interviewing";

/** The statuses `set` writes: a reply from the employer, Harsh skipping a queued job, or a confirmation mail proving a submission. */
export type SetStatus = ReplyStatus | "Skipped" | "Submitted";

/** Every status the tracker script accepts (cv/lib/tracker-io.mjs STATUSES), in its order. */
export const TRACKER_STATUSES = [
  "Evaluated", "Skipped", "Drafting", "Queued", "NeedsYou", "Submitted", "Applied", "Interviewing", "Offer", "Rejected", "Withdrawn",
] as const;
export type TrackerStatus = (typeof TRACKER_STATUSES)[number];

/**
 * Sets an application's status through the tracker script (`set <folder> <Status>`),
 * for a reply from the employer or a skipped job. Returns null when it passed, otherwise what went wrong.
 * Repeating it is harmless.
 */
export function setStatus(script: TrackerScript, folder: string, status: SetStatus | TrackerStatus): string | null {
  const r = spawnSync(script.node, [join("cv", "tracker.mjs"), "set", folder, status], {
    cwd: script.resumesDir,
    encoding: "utf8",
    timeout: script.timeoutMs,
  });
  if (r.error) return `tracker set: ${r.error.message}`;
  if (r.status !== 0) {
    const output = (r.stderr || r.stdout || "").trim();
    return `tracker set exited with ${r.status ?? r.signal}${output ? `: ${output}` : ""}`;
  }
  return null;
}
