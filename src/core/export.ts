// Export: the ledger, the event log and the tracker as JSON and CSV files in a folder of the
// user's, so their data is never only inside Otium. Owns the files and their columns. It
// reads these three stores and nothing else, so no setting or secret can reach a file.

import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

import { trackerEntries } from "../tracker/tracker.ts";
import { errorMessage } from "../util/error.ts";
import { allEvents } from "./events.ts";
import { ledgerJobs } from "./ledger.ts";
import { Refusal } from "./refusal.ts";

type Values = Record<string, unknown>;

export interface Table {
  name: string;
  rows: Values[];
  /** The rows as the CSV has them: one flat value per column. */
  flat: Values[];
  columns: string[];
}

/** The three stores as they are now, read on the caller's connection so that they agree with each other. */
export function exportTables(db: DatabaseSync): Table[] {
  const jobs = ledgerJobs(db);
  const events = allEvents(db);
  const tracker = trackerEntries(db).map((e) => ({ ...e }));
  return [
    { name: "ledger", rows: jobs, flat: jobs.map((j) => ({ ...j, origins: JSON.stringify(j.origins) })), columns: ["id", "company", "role", "url", "status", "channel", "followUp", "deadline", "contacts", "notes", "addedAt", "updatedAt", "origins"] },
    {
      name: "events",
      rows: events,
      flat: events.map((e) => ({ at: e.at, subject: e.subject.kind, id: e.subject.id, kind: e.kind, who: e.who, reason: e.reason, from: e.change.from, to: e.change.to })),
      columns: ["at", "subject", "id", "kind", "who", "reason", "from", "to"],
    },
    {
      name: "tracker",
      rows: tracker,
      flat: tracker,
      columns: ["company", "role", "status", "channel", "verdict", "date_added", "date_status_changed", "archived", "source_url", "folder", "notes"],
    },
  ];
}

// A spreadsheet runs a cell that starts like a formula, and company names and reasons come from
// pages and agents; the JSON keeps every value as it is.
function cell(value: unknown): string {
  const text = value === null || value === undefined ? "" : String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

const csv = (t: Table): string => [t.columns, ...t.flat.map((r) => t.columns.map((c) => r[c]))].map((line) => `${line.map(cell).join(",")}\r\n`).join("");

/** Refuses a folder that cannot take an export: not an absolute path, or one that already holds something. */
export function checkFolder(folder: string): void {
  if (!isAbsolute(folder)) throw new Refusal(`Give the folder as an absolute path, not ${folder}.`);
  let held: string[];
  try {
    held = readdirSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new Refusal(`Cannot export to ${folder}: ${errorMessage(error)}`);
  }
  if (held.length > 0) throw new Refusal(`The folder ${folder} is not empty. Give a new or empty one, so that nothing is overwritten.`);
}

/** Writes each table as JSON and CSV into the folder, readable by the user only; returns the file names. */
export function writeExport(folder: string, tables: Table[]): string[] {
  try {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return tables.flatMap((t) => {
      const files = [
        [`${t.name}.json`, `${JSON.stringify(t.rows, null, 2)}\n`],
        [`${t.name}.csv`, csv(t)],
      ] as const;
      for (const [name, text] of files) writeFileSync(join(folder, name), text, { flag: "wx", mode: 0o600 });
      return files.map(([name]) => name);
    });
  } catch (error) {
    throw new Refusal(`Cannot export to ${folder}: ${errorMessage(error)}`);
  }
}
