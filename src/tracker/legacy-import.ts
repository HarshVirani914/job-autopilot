// The one-time import of applications/tracker.yml, the tracker from before otium.db (and its
// generated TRACKER.md, no longer written). Ported from the owner's Resumes repository
// (cv/lib/tracker-io.mjs, MIT; see README). The file is renamed to tracker.yml.imported, a
// backup that is never read again.

import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { parse } from "yaml";

import { TrackerError, transaction, writeRow } from "./db.ts";
import { normalize } from "./entry.ts";

const legacyYml = (dataDir: string): string => join(dataDir, "applications", "tracker.yml");

/** Imports a tracker.yml if the data directory has one, in one transaction. */
export function importLegacy(db: DatabaseSync, dataDir: string): void {
  const yml = legacyYml(dataDir);
  if (!existsSync(yml)) return;
  let doc: unknown;
  try {
    doc = parse(readFileSync(yml, "utf8"));
  } catch (error) {
    throw new TrackerError(`Cannot read the tracker ${yml}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (doc !== null && doc !== undefined && !Array.isArray(doc)) throw new TrackerError(`The tracker ${yml} is not a list of applications.`);
  const rows = ((doc ?? []) as unknown[]).map((row, i) => {
    const r = typeof row === "object" && row !== null ? (row as Record<string, unknown>) : {};
    if (typeof r["company"] !== "string" || typeof r["role"] !== "string") {
      throw new TrackerError(`Tracker row ${i + 1} in ${yml} has no company or role.`);
    }
    return normalize(r);
  });
  transaction(db, () => {
    // Another process may have imported it a moment ago: its rows win, the same rows are ignored.
    for (const e of rows) writeRow(db, e, true);
  });
  let backup = `${yml}.imported`;
  for (let n = 2; existsSync(backup); n++) backup = `${yml}.imported-${n}`;
  try {
    renameSync(yml, backup);
  } catch {
    // A second process renamed it first.
  }
}
