// The Tracker: one open handle on otium.db and everything a caller may do to the rows. This
// is the only code that reads or writes them (the review UI, the gate, applying, replies,
// discovery and the `tracker` command all come through here). otium.db is SQLite in WAL
// mode, so two processes writing at once never lose an update. Archiving or deleting a row
// moves or deletes its application folder in the same step.

import type { DatabaseSync } from "node:sqlite";

import {
  deleteRow, markArchived, openDatabase, selectAll, selectOne, transaction, writeRow,
} from "./db.ts";
import {
  CHANNELS, isChannel, isStatus, normalize, today, TRACKER_STATUSES,
  type EntryUpdate, type TrackerEntry, type TrackerStatus,
} from "./entry.ts";
import { archiveFolder, removeFolder, type FolderFailure } from "./folders.ts";
import { importLegacy } from "./legacy-import.ts";
import { matchEntries, postingMatcher, type Posting } from "./match.ts";

export class Tracker {
  readonly #db: DatabaseSync;
  readonly dataDir: string;

  private constructor(dataDir: string, db: DatabaseSync) {
    this.dataDir = dataDir;
    this.#db = db;
  }

  /** Opens the tracker of a user data directory, creating otium.db and importing a tracker.yml on first use. */
  static open(dataDir: string): Tracker {
    const db = openDatabase(dataDir);
    try {
      importLegacy(db, dataDir);
    } catch (error) {
      db.close();
      throw error;
    }
    return new Tracker(dataDir, db);
  }

  /** Opens the tracker, runs `work` and closes it again, whatever `work` does. */
  static use<T>(dataDir: string, work: (tracker: Tracker) => T): T {
    const tracker = Tracker.open(dataDir);
    try {
      return work(tracker);
    } finally {
      tracker.close();
    }
  }

  close(): void {
    this.#db.close();
  }

  /** Every row by date added; archived rows only with `all`. */
  list(options: { all?: boolean } = {}): TrackerEntry[] {
    return selectAll(this.#db, options);
  }

  /** Rows matching a folder name, a folder path, or a part of "company role" (archived ones too). */
  find(query: string): TrackerEntry[] {
    return matchEntries(this.list({ all: true }), query);
  }

  /** The one row a query matches; throws when none or several do. */
  one(query: string): TrackerEntry {
    const hits = this.find(query);
    if (hits.length === 0) throw new Error(`no application matches "${query}"`);
    if (hits.length > 1) {
      throw new Error(`"${query}" matches ${hits.length} applications:\n${hits.map((e) => `  ${e.company} — ${e.role} (${e.folder})`).join("\n")}\nUse the folder name.`);
    }
    return hits[0] as TrackerEntry;
  }

  /** Adds the row, or updates the one with the same company and role. */
  upsert(update: EntryUpdate): TrackerEntry {
    return transaction(this.#db, () => this.#upsert(update));
  }

  /** Sets the status of the one application a query (folder name or path, or part of its name) names. */
  setStatus(query: string, status: TrackerStatus): TrackerEntry {
    return this.#updateOne(query, { status });
  }

  /** Replaces the note of the one application a query names. */
  setNote(query: string, notes: string): TrackerEntry {
    return this.#updateOne(query, { notes });
  }

  /**
   * Moves application folders to applications/_archive/ and marks their rows archived. The
   * rows stay, so the history is kept. A folder that cannot be moved leaves its row alone.
   */
  archive(targets: TrackerEntry[]): { moved: string[]; errors: FolderFailure[] } {
    const moved: string[] = [];
    const errors: FolderFailure[] = [];
    transaction(this.#db, () => {
      for (const target of targets) {
        const e = selectOne(this.#db, target.company, target.role);
        if (!e || e.archived) continue;
        let folder = e.folder;
        try {
          const dest = archiveFolder(this.dataDir, e.folder);
          if (dest) moved.push((folder = dest));
        } catch (err) {
          errors.push({ folder: e.folder, message: (err as Error).message });
          continue;
        }
        markArchived(this.#db, e, folder);
      }
    });
    return { moved, errors };
  }

  /**
   * Removes rows and permanently deletes their folders (inside applications/ only). A row
   * whose folder could not be deleted stays, so nothing is left behind unrecorded.
   */
  remove(targets: TrackerEntry[]): { removed: string[]; errors: FolderFailure[] } {
    const removed: string[] = [];
    const errors: FolderFailure[] = [];
    transaction(this.#db, () => {
      for (const target of targets) {
        const e = selectOne(this.#db, target.company, target.role);
        if (!e) continue;
        try {
          if (removeFolder(this.dataDir, e.folder)) removed.push(e.folder);
        } catch (err) {
          errors.push({ folder: e.folder, message: (err as Error).message });
          continue;
        }
        deleteRow(this.#db, e);
      }
    });
    return { removed, errors };
  }

  /** A matcher for discovery: the row a posting repeats, if any. Reads every row once; see postingMatcher. */
  matcher(similarity: number): (posting: Posting) => TrackerEntry | undefined {
    return postingMatcher(this.list({ all: true }), similarity);
  }

  // ---- inside ----

  #updateOne(query: string, change: { status: TrackerStatus } | { notes: string }): TrackerEntry {
    return transaction(this.#db, () => {
      const e = this.one(query);
      return this.#upsert({ company: e.company, role: e.role, ...change });
    });
  }

  #upsert(update: EntryUpdate): TrackerEntry {
    const prior: Partial<TrackerEntry> = selectOne(this.#db, update.company, update.role) ?? {};
    const status = update.status ?? prior.status ?? "Evaluated";
    if (!isStatus(status)) throw new Error(`invalid status "${String(status)}" — use one of ${TRACKER_STATUSES.join(", ")}`);
    if (update.channel !== undefined && !isChannel(update.channel)) {
      throw new Error(`invalid channel "${String(update.channel)}" — use one of ${CHANNELS.join(", ")}`);
    }
    const merged = normalize({
      ...prior,
      ...Object.fromEntries(Object.entries(update).filter(([, v]) => v !== undefined)),
      status,
      date_added: prior.date_added || today(),
      date_status_changed: status !== prior.status ? today() : prior.date_status_changed || today(),
    });
    writeRow(this.#db, merged);
    return merged;
  }
}
