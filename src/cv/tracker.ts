// The tracker: applications/tracker.yml in the user data directory, and the TRACKER.md
// view generated from it. This module is the only place either file is written (the
// review UI, the gate, applying and replies all come through here, and so does the
// `tracker` command for the user).
//
// Ported from the owner's Resumes repository (cv/lib/tracker-io.mjs, MIT; see README).
// The file stays readable by YAML 1.1 readers such as js-yaml: dates are quoted.

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { parse, stringify } from "yaml";

/**
 * Every status, in order. Queued, NeedsYou and Submitted are set by the autopilot:
 * Queued = drafted, waiting for the user's one-click approval; NeedsYou = paused on a
 * blocker (CAPTCHA, login, unknown question); Submitted = sent overnight.
 */
export const TRACKER_STATUSES = [
  "Evaluated", "Skipped", "Drafting", "Queued", "NeedsYou", "Submitted", "Applied", "Interviewing", "Offer", "Rejected", "Withdrawn",
] as const;
export type TrackerStatus = (typeof TRACKER_STATUSES)[number];
export const CLOSED_STATUSES: readonly TrackerStatus[] = ["Skipped", "Rejected", "Withdrawn"];

/** How an application was made. Rows written before the field existed read as manual. */
export const CHANNELS = ["manual", "autopilot"] as const;
export type Channel = (typeof CHANNELS)[number];

export interface TrackerEntry {
  company: string;
  role: string;
  /** Relative to the data directory, for example applications/Acme_AIIntern. */
  folder: string;
  source_url: string;
  status: TrackerStatus;
  verdict: string;
  date_added: string;
  date_status_changed: string;
  archived: boolean;
  channel: Channel;
  notes: string;
}

/** The fields an upsert may set; company and role identify the row. */
export type EntryUpdate = Pick<TrackerEntry, "company" | "role"> & Partial<Omit<TrackerEntry, "company" | "role">>;

export const trackerYml = (dataDir: string): string => join(dataDir, "applications", "tracker.yml");
export const trackerMd = (dataDir: string): string => join(dataDir, "applications", "TRACKER.md");

const today = (): string => new Date().toISOString().slice(0, 10);
const str = (v: unknown): string => (v === undefined || v === null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : String(v));

function isStatus(s: unknown): s is TrackerStatus {
  return (TRACKER_STATUSES as readonly unknown[]).includes(s);
}
function isChannel(c: unknown): c is Channel {
  return (CHANNELS as readonly unknown[]).includes(c);
}

function normalize(e: Record<string, unknown>): TrackerEntry {
  const status = e["status"] ?? "Evaluated";
  const channel = e["channel"] || "manual";
  return {
    company: str(e["company"]),
    role: str(e["role"]),
    folder: str(e["folder"]),
    source_url: str(e["source_url"]),
    status: isStatus(status) ? status : "Evaluated",
    verdict: str(e["verdict"]),
    date_added: str(e["date_added"]),
    date_status_changed: str(e["date_status_changed"]),
    archived: Boolean(e["archived"]),
    channel: isChannel(channel) ? channel : "manual",
    notes: str(e["notes"]),
  };
}

/** The rows of a tracker file; none when it does not exist. */
export function readTracker(ymlPath: string): TrackerEntry[] {
  if (!existsSync(ymlPath)) return [];
  const data: unknown = parse(readFileSync(ymlPath, "utf8"));
  return Array.isArray(data) ? data.map((e) => normalize(e as Record<string, unknown>)) : [];
}

const dedupKey = (company: string, role: string): string => `${company.toLowerCase().trim()}::${role.toLowerCase().trim()}`;
const entryKey = (e: Pick<TrackerEntry, "company" | "role">): string => dedupKey(e.company, e.role);

/** Rows matching a folder name, a folder path, or a case-insensitive part of "company role". */
export function matchEntries(entries: TrackerEntry[], query: string): TrackerEntry[] {
  const q = query.toLowerCase().trim();
  const byFolder = entries.filter((e) => e.folder && (basename(e.folder).toLowerCase() === q || e.folder.toLowerCase() === q));
  if (byFolder.length) return byFolder;
  return entries.filter((e) => `${e.company} ${e.role}`.toLowerCase().includes(q));
}

/** The one row a query matches; throws when none or several do. */
export function oneEntry(entries: TrackerEntry[], query: string): TrackerEntry {
  const hits = matchEntries(entries, query);
  if (hits.length === 0) throw new Error(`no application matches "${query}"`);
  if (hits.length > 1) {
    throw new Error(`"${query}" matches ${hits.length} applications:\n${hits.map((e) => `  ${e.company} — ${e.role} (${e.folder})`).join("\n")}\nUse the folder name.`);
  }
  return hits[0] as TrackerEntry;
}

/** A folder's absolute path, only when it lies inside applications/ (safety guard). */
export function resolveApplicationFolder(folder: string, dataDir: string): string | null {
  if (!folder) return null;
  const resolved = resolve(dataDir, folder);
  const rel = relative(join(dataDir, "applications"), resolved);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return resolved;
}

/** Adds the row, or updates the one with the same company and role. */
export function upsertEntry(entries: TrackerEntry[], update: EntryUpdate): TrackerEntry[] {
  const idx = entries.findIndex((e) => entryKey(e) === entryKey(update));
  const prior: Partial<TrackerEntry> = idx === -1 ? {} : (entries[idx] as TrackerEntry);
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
  const next = [...entries];
  if (idx === -1) next.push(merged);
  else next[idx] = merged;
  return next;
}

/**
 * Moves application folders to applications/_archive/ and marks the rows archived. The
 * rows stay, so the history is kept.
 */
export function archiveApplications(entries: TrackerEntry[], targets: TrackerEntry[], dataDir: string) {
  const moved: string[] = [];
  const errors: { folder: string; message: string }[] = [];
  const archiveDir = join(dataDir, "applications", "_archive");
  const keys = new Set(targets.map(entryKey));
  const next = entries.map((e) => {
    if (!keys.has(entryKey(e)) || e.archived) return e;
    const src = resolveApplicationFolder(e.folder, dataDir);
    let folder = e.folder;
    if (src && existsSync(src)) {
      try {
        mkdirSync(archiveDir, { recursive: true });
        const dest = join(archiveDir, basename(src));
        if (existsSync(dest)) throw new Error(`${relative(dataDir, dest)} already exists`);
        renameSync(src, dest);
        folder = relative(dataDir, dest);
        moved.push(folder);
      } catch (err) {
        errors.push({ folder: e.folder, message: (err as Error).message });
        return e;
      }
    }
    return { ...e, folder, archived: true };
  });
  return { entries: next, moved, errors };
}

/** Removes rows and permanently deletes their folders (inside applications/ only). */
export function deleteApplications(entries: TrackerEntry[], targets: TrackerEntry[], dataDir: string) {
  const removed: string[] = [];
  const errors: { folder: string; message: string }[] = [];
  const keys = new Set(targets.map(entryKey));
  for (const e of targets) {
    const dir = resolveApplicationFolder(e.folder, dataDir);
    if (!dir || !existsSync(dir)) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
      removed.push(e.folder);
    } catch (err) {
      errors.push({ folder: e.folder, message: (err as Error).message });
    }
  }
  return { entries: entries.filter((e) => !keys.has(entryKey(e))), removed, errors };
}

export function renderTrackerMarkdown(entries: TrackerEntry[]): string {
  const head = "| # | Added | Company | Role | Status | Changed | Channel | Folder | Notes |\n|---|---|---|---|---|---|---|---|---|";
  const row = (e: TrackerEntry, i: number): string =>
    `| ${i + 1} | ${e.date_added} | ${e.company} | ${e.role} | ${e.status} | ${e.date_status_changed} | ${e.channel} | ${e.folder ? `[open](../${e.folder})` : "—"} | ${e.notes} |`;
  const active = entries.filter((e) => !e.archived);
  const archived = entries.filter((e) => e.archived);
  const counts = TRACKER_STATUSES.map((s) => [s, active.filter((e) => e.status === s).length] as const).filter(([, n]) => n);
  let md = "# Applications\n\n_Generated from `tracker.yml` by the tracker command — do not edit by hand._\n\n";
  md += counts.map(([s, n]) => `${s}: ${n}`).join(" · ") + "\n\n";
  md += `## Active (${active.length})\n\n${head}\n${active.map(row).join("\n")}\n`;
  if (archived.length) md += `\n## Archived (${archived.length})\n\n${head}\n${archived.map(row).join("\n")}\n`;
  return md;
}

/** Writes tracker.yml (sorted by date added) and its TRACKER.md view. */
export function writeTracker(dataDir: string, entries: TrackerEntry[]): TrackerEntry[] {
  const sorted = entries.map((e) => normalize({ ...e })).sort((a, b) => a.date_added.localeCompare(b.date_added));
  mkdirSync(join(dataDir, "applications"), { recursive: true });
  writeFileSync(trackerYml(dataDir), stringify(sorted, { version: "1.1", lineWidth: 0 }), "utf8");
  writeFileSync(trackerMd(dataDir), renderTrackerMarkdown(sorted), "utf8");
  return sorted;
}

/** Reads the tracker, applies the change, writes it back. */
export function updateTracker(dataDir: string, change: (entries: TrackerEntry[]) => TrackerEntry[]): TrackerEntry[] {
  return writeTracker(dataDir, change(readTracker(trackerYml(dataDir))));
}
