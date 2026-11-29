// What the autopilot and the review UI call: each writes one row through the Tracker, returns
// null when it passed, else what went wrong, and can be repeated.

import { Tracker } from "./store.ts";
import type { TrackerStatus } from "./entry.ts";

/** An application as the autopilot records it. */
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
/** The tracker statuses a reply from the employer sets. */
export type ReplyStatus = "Rejected" | "Interviewing";
/** The statuses `setStatus` writes: a reply, the user skipping a queued job, or a confirmation mail proving a submission. */
export type SetStatus = ReplyStatus | "Skipped" | "Submitted";

function attempt(what: string, dataDir: string, write: (tracker: Tracker) => unknown): string | null {
  try {
    Tracker.use(dataDir, write);
    return null;
  } catch (err) {
    return `tracker ${what}: ${(err as Error).message}`;
  }
}

/**
 * Adds (or updates) the application's row as Queued with channel autopilot and saves
 * the note. The row with the same company and role is updated.
 */
export function writeQueued(dataDir: string, app: QueuedApplication): string | null {
  return writeApplication(dataDir, app, "Queued");
}

/** As writeQueued, with the given status: NeedsYou for a flagged job, Submitted for a sent one. */
export function writeApplication(dataDir: string, app: QueuedApplication, status: AutopilotStatus): string | null {
  return attempt("add", dataDir, (tracker) =>
    tracker.upsert({
      company: app.company,
      role: app.role,
      folder: app.folder,
      status,
      channel: "autopilot",
      notes: app.note,
      ...(app.url ? { source_url: app.url } : {}),
      ...(app.verdict ? { verdict: app.verdict } : {}),
    }),
  );
}

/** Sets the status of the application in `folder` (a folder name or path). */
export function setStatus(dataDir: string, folder: string, status: SetStatus | TrackerStatus): string | null {
  return attempt("set", dataDir, (tracker) => tracker.setStatus(folder, status));
}
