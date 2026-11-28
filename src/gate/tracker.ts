// Writes the autopilot's applications to the user's tracker (spec user story 63: the
// tracker is changed only through src/cv/tracker.ts). Each call returns null when it
// passed, otherwise what went wrong, and can be repeated.

import { oneEntry, updateTracker, upsertEntry, TRACKER_STATUSES, type TrackerStatus } from "../cv/tracker.ts";

export { TRACKER_STATUSES, type TrackerStatus };

/** Where the tracker lives: its applications/tracker.yml in the user data directory. */
export interface TrackerLocation {
  /** The user data directory, whose applications/tracker.yml is written. */
  dataDir: string;
}

export interface QueuedApplication {
  company: string;
  role: string;
  /** Relative to the data directory, for example applications/Acme_AIIntern. */
  folder: string;
  url: string | null;
  verdict: string | null;
  /** Why the job is held for the user, or what was sent; saved as the row's note. */
  note: string;
}

/** The tracker statuses the autopilot writes. */
export type AutopilotStatus = "Queued" | "NeedsYou" | "Submitted";

/**
 * Adds (or updates) the application's row as Queued with channel autopilot and saves
 * the note. The row with the same company and role is updated.
 */
export function writeQueued(tracker: TrackerLocation, app: QueuedApplication): string | null {
  return writeApplication(tracker, app, "Queued");
}

/** As writeQueued, with the given status: NeedsYou for a flagged job, Submitted for a sent one. */
export function writeApplication(tracker: TrackerLocation, app: QueuedApplication, status: AutopilotStatus): string | null {
  return attempt("add", () =>
    updateTracker(tracker.dataDir, (entries) =>
      upsertEntry(entries, {
        company: app.company,
        role: app.role,
        folder: app.folder,
        status,
        channel: "autopilot",
        notes: app.note,
        ...(app.url ? { source_url: app.url } : {}),
        ...(app.verdict ? { verdict: app.verdict } : {}),
      }),
    ),
  );
}

/** The tracker statuses a reply from the employer sets. */
export type ReplyStatus = "Rejected" | "Interviewing";

/** The statuses `set` writes: a reply from the employer, the user skipping a queued job, or a confirmation mail proving a submission. */
export type SetStatus = ReplyStatus | "Skipped" | "Submitted";

/** Sets the status of the application in `folder` (a folder name or path). */
export function setStatus(tracker: TrackerLocation, folder: string, status: SetStatus | TrackerStatus): string | null {
  return attempt("set", () =>
    updateTracker(tracker.dataDir, (entries) => {
      const e = oneEntry(entries, folder);
      return upsertEntry(entries, { company: e.company, role: e.role, status });
    }),
  );
}

function attempt(what: string, write: () => unknown): string | null {
  try {
    write();
    return null;
  } catch (err) {
    return `tracker ${what}: ${(err as Error).message}`;
  }
}
