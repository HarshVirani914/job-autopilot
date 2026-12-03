// The user's facts in the core: the profile and the story cards, imported from the user data
// directory, kept as versions only the user approves, and exported back. Owns their table, the
// checks a new version passes and the directory tailoring reads them from; the files the user
// keeps are written only by an export.

import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parse } from "yaml";
import { z } from "zod";

import { dataPaths, type DataPaths } from "../config/data-dir.ts";
import { loadLogistics } from "../discovery/logistics.ts";
import { loadSkills } from "../discovery/scoring.ts";
import { errorMessage } from "../util/error.ts";
import { keptDocumentPaths } from "./documents.ts";
import { appendEvent } from "./events.ts";
import { Refusal } from "./refusal.ts";
import type { Change } from "./runs.ts";

const PROFILE = "profile/personal_profile.yml";
const STORY = /^stories\/[A-Za-z0-9][A-Za-z0-9._-]*\.yml$/;
/** Where the approved versions are laid out for what reads files; inside the user data directory. */
const VIEW = ".approved";

export const factShape = z.strictObject({
  path: z.string(),
  version: z.number().int(),
  at: z.string(),
  who: z.string(),
  note: z.string(),
  /** Whether the user's file now says something else than the approved version. */
  fileDiffers: z.boolean(),
});

export const changeShape = z.strictObject({ kind: z.enum(["same", "added", "removed"]), text: z.string() });

export const factDetailShape = z.strictObject({
  path: z.string(),
  version: z.number().int(),
  at: z.string(),
  who: z.string(),
  note: z.string(),
  content: z.string(),
  /** This version against the one before it, line by line; the first version adds every line. */
  changes: z.array(changeShape),
  /** Every version, the newest first. */
  versions: z.array(z.strictObject({ version: z.number().int(), at: z.string(), who: z.string(), note: z.string() })),
});

type Row = { path: string; version: number; content: string; who: string; note: string; at: string };

/** The newest version of every fact: the profile first, then the story cards by name. */
const latest = (db: DatabaseSync): Row[] =>
  (
    db
      .prepare("SELECT * FROM core_facts f WHERE version = (SELECT MAX(version) FROM core_facts g WHERE g.path = f.path) ORDER BY path <> ?, path")
      .all(PROFILE) as Row[]
  ).map((r) => ({ ...r }));

const versionsOf = (db: DatabaseSync, path: string): Row[] => db.prepare("SELECT * FROM core_facts WHERE path = ? ORDER BY version DESC").all(path) as Row[];

const userFiles = (dataDir: string, env: Record<string, string | undefined>): DataPaths => dataPaths({ ...env, AUTOPILOT_DATA: resolve(dataDir), AUTOPILOT_RESUMES: "" });

const fileOf = (files: DataPaths, path: string): string => (path === PROFILE ? files.profilePath : join(files.dataDir, path));

const textOf = (file: string): string | null => (existsSync(file) ? readFileSync(file, "utf8") : null);

function add(c: Change, path: string, content: string, note: string): number {
  const version = Number((c.db.prepare("SELECT COALESCE(MAX(version), 0) AS n FROM core_facts WHERE path = ?").get(path) as { n: number }).n) + 1;
  c.db.prepare("INSERT INTO core_facts (path, version, content, who, note, at) VALUES (?, ?, ?, ?, ?, ?)").run(path, version, content, c.who, note, c.at);
  appendEvent(c.db, { subject: { kind: "fact", id: path }, kind: "fact_approved", who: c.who, reason: note || c.reason, change: { from: version === 1 ? null : `version ${version - 1}`, to: `version ${version}` }, at: c.at });
  return version;
}

/** Takes in the profile and every story card; a file the approved version already matches adds nothing. No file is changed. */
export function importFacts(c: Change, dataDir: string, env: Record<string, string | undefined>): { added: { path: string; version: number }[]; unchanged: number } {
  const files = userFiles(dataDir, env);
  const stories = join(files.dataDir, "stories");
  const paths = [PROFILE, ...(existsSync(stories) ? readdirSync(stories).sort().map((name) => `stories/${name}`).filter((p) => STORY.test(p)) : [])];
  const kept = new Map(latest(c.db).map((r) => [r.path, r.content]));
  const added: { path: string; version: number }[] = [];
  let unchanged = 0;
  for (const path of paths) {
    const content = textOf(fileOf(files, path));
    if (content === null) continue;
    if (kept.get(path) === content) unchanged++;
    else {
      check(path, content);
      added.push({ path, version: add(c, path, content, "imported from the file") });
    }
  }
  if (added.length === 0 && unchanged === 0) throw new Refusal(`There is no profile or story card to import under ${files.dataDir}.`);
  return { added, unchanged };
}

export function listFacts(db: DatabaseSync, dataDir: string, env: Record<string, string | undefined>): z.infer<typeof factShape>[] {
  const files = userFiles(dataDir, env);
  return latest(db).map(({ path, version, at, who, note, content }) => ({ path, version, at, who, note, fileDiffers: textOf(fileOf(files, path)) !== content }));
}

/** One version of a fact, by default the newest, with what it changed; refused when there is none. */
export function factOf(db: DatabaseSync, path: string, version?: number): z.infer<typeof factDetailShape> {
  const versions = versionsOf(db, path);
  const i = version === undefined ? 0 : versions.findIndex((v) => v.version === version);
  const row = versions[i];
  if (!row) throw new Refusal(versions.length === 0 ? `No fact is kept as ${path}.` : `${path} has no version ${version}.`);
  const { content, at, who, note } = row;
  return { path, version: row.version, at, who, note, content, changes: diff(versions[i + 1]?.content ?? "", content), versions: versions.map((v) => ({ version: v.version, at: v.at, who: v.who, note: v.note })) };
}

/** Refuses a version the pipeline could not read. */
function check(path: string, content: string): void {
  if (path !== PROFILE && !STORY.test(path)) throw new Refusal(`${path} is not the profile (${PROFILE}) or a story card (stories/<name>.yml).`);
  let doc: unknown;
  try {
    doc = parse(content);
  } catch (error) {
    throw new Refusal(`${path} is not valid YAML: ${errorMessage(error)}`);
  }
  if (typeof doc !== "object" || doc === null || Array.isArray(doc)) throw new Refusal(`${path} holds no fields.`);
  if (path !== PROFILE) {
    if (typeof (doc as Record<string, unknown>)["id"] !== "string") throw new Refusal(`${path} needs an id.`);
    return;
  }
  const folder = mkdtempSync(join(tmpdir(), "otium-profile-"));
  const file = join(folder, "personal_profile.yml");
  try {
    writeFileSync(file, content, { mode: 0o600 });
    loadLogistics(file);
    loadSkills(file);
  } catch (error) {
    throw new Refusal(errorMessage(error).replaceAll(file, path));
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** Approves a new version of a fact; refused when it cannot be read or the fact moved on from `basedOn` (0 for a new one). */
export function saveFact(c: Change, path: string, content: string, basedOn: number, note: string): number {
  check(path, content);
  const [now] = versionsOf(c.db, path);
  const version = now?.version ?? 0;
  if (version !== basedOn) throw new Refusal(`${path} is at version ${version}, not ${basedOn}. Read it again and redo your change.`);
  if (now?.content === content) throw new Refusal(`${path} already says that.`);
  return add(c, path, content, note);
}

/** Approves an earlier version's text again, as a new version. */
export function restoreFact(c: Change, path: string, version: number): number {
  const old = factOf(c.db, path, version);
  if (old.versions[0]?.version === version) throw new Refusal(`${path} is at version ${version} already.`);
  return add(c, path, old.content, `restored version ${version}`);
}

/** Writes the approved versions into a folder, by default over the user's own files; a file it replaces is kept beside it. */
export function exportFacts(c: Change, dataDir: string, env: Record<string, string | undefined>, folder: string | undefined): { folder: string; written: string[]; backups: string[] } {
  if (folder !== undefined && !isAbsolute(folder)) throw new Refusal(`Give the folder as an absolute path, not ${folder}.`);
  const rows = latest(c.db);
  if (rows.length === 0) throw new Refusal("Nothing has been imported yet, so there is nothing to export.");
  const files = userFiles(dataDir, env);
  const into = folder ?? files.dataDir;
  const written: string[] = [];
  const backups: string[] = [];
  for (const { path, content } of rows) {
    const target = folder === undefined ? fileOf(files, path) : join(folder, path);
    const there = textOf(target);
    if (there === content) continue;
    mkdirSync(dirname(target), { recursive: true });
    if (there !== null) {
      const backup = `${target}.before-export-${c.at.replaceAll(":", "-")}`;
      copyFileSync(target, backup);
      backups.push(backup);
    }
    writeFileSync(target, content);
    written.push(path);
  }
  appendEvent(c.db, { subject: { kind: "fact", id: "export" }, kind: "facts_exported", who: c.who, reason: c.reason, change: { from: null, to: `${written.length} files into ${into}` }, at: c.at });
  return { folder: into, written, backups };
}

/** The approved versions, or none before the first import. Read on its own connection, which may be asked inside a transaction. */
function approved(dataDir: string): Row[] {
  const file = join(dataDir, "otium.db");
  if (!existsSync(file)) return [];
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 10000;");
    return db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'core_facts'").get() ? latest(db) : [];
  } finally {
    db.close();
  }
}

const present = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false }) !== undefined;

const link = (target: string, at: string): void => {
  if (!present(at)) symlinkSync(target, at);
};

/**
 * Lays the approved versions out as a user data directory: the facts as files of their own, and
 * everything else a link to the user's.
 */
function layOut(dataDir: string, rows: Row[]): string {
  const view = join(dataDir, VIEW);
  const own = new Set(rows.map((r) => r.path));
  // What a command writes must reach the user's directory, so the folders it writes into exist before they are linked.
  for (const folder of ["applications", "library"]) mkdirSync(join(dataDir, folder), { recursive: true });
  for (const folder of ["profile", "stories"]) mkdirSync(join(view, folder), { recursive: true, mode: 0o700 });
  for (const name of readdirSync(dataDir)) {
    if (name !== VIEW && name !== "profile" && name !== "stories" && !name.startsWith("otium.db")) link(join("..", name), join(view, name));
  }
  const profile = join(dataDir, "profile");
  for (const name of existsSync(profile) ? readdirSync(profile) : []) {
    if (!own.has(`profile/${name}`)) link(join("..", "..", "profile", name), join(view, "profile", name));
  }
  for (const folder of ["profile", "stories"]) {
    for (const entry of readdirSync(join(view, folder), { withFileTypes: true })) {
      if (entry.isFile() && !own.has(`${folder}/${entry.name}`)) rmSync(join(view, folder, entry.name), { force: true });
    }
  }
  for (const { path, content } of rows) {
    const target = join(view, path);
    if (textOf(target) === content && !lstatSync(target).isSymbolicLink()) continue;
    // Renamed into place, so that a command reading it never sees half a file.
    const next = `${target}.${process.pid}.next`;
    writeFileSync(next, content, { mode: 0o600 });
    renameSync(next, target);
  }
  return view;
}

/**
 * The user data paths the core reads: once facts or documents were imported, they are the kept
 * versions, whatever the user's files say now.
 */
export function userPaths(dataDir: string, env: Record<string, string | undefined>): DataPaths & { cvDir: string } {
  const own = userFiles(dataDir, env);
  const files = { ...own, ...keptDocumentPaths(own.dataDir) };
  const rows = approved(files.dataDir);
  if (rows.length === 0) return { ...files, cvDir: files.dataDir };
  const view = layOut(files.dataDir, rows);
  return { ...files, profilePath: join(view, PROFILE), cvDir: view };
}

/** Beyond this many line pairs a comparison shows the old text removed and the new added. */
const MOST_PAIRS = 4_000_000;

/** The lines of two texts, in order, as kept, removed or added. */
function diff(before: string, after: string): z.infer<typeof changeShape>[] {
  const lines = (text: string): string[] => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));
  const a = lines(before);
  const b = lines(after);
  const of = (kind: "same" | "added" | "removed") => (text: string) => ({ kind, text });
  if (a.length * b.length > MOST_PAIRS) return [...a.map(of("removed")), ...b.map(of("added"))];
  // common[i][j] is the length of the longest run of shared lines of a from i and b from j.
  const common = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) common[i]![j] = a[i] === b[j] ? common[i + 1]![j + 1]! + 1 : Math.max(common[i + 1]![j]!, common[i]![j + 1]!);
  }
  const out: z.infer<typeof changeShape>[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      out.push(of("same")(a[i]!));
      i++;
      j++;
    } else if (i < a.length && (j === b.length || common[i + 1]![j]! >= common[i]![j + 1]!)) out.push(of("removed")(a[i++]!));
    else out.push(of("added")(b[j++]!));
  }
  return out;
}
