// The settings store: every setting the user may change, kept in otium.db of the user data
// directory (docs/adr/0002-settings-in-the-user-database.md). Owns reading, validating, writing,
// resetting and the change history. Secrets are not here (secrets.ts); where a value came from
// (a YAML file at the first start) is import.ts, and the shape of one setting is definitions.ts.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { parseBoards } from "../boards/config.ts";
import { parseSearch } from "../discovery/search.ts";
import { parseManual } from "../discovery/registry.ts";
import { parsePipeline } from "../pacing/config.ts";
import { errorMessage } from "../util/error.ts";
import { DEFINITIONS, definition, normalise, type SettingDef } from "./definitions.ts";
import type { DocumentName, SettingsReader } from "./source.ts";

/** A value was refused: `problems` names each setting and why. */
export class SettingsError extends Error {
  readonly problems: { key: string; message: string }[];
  constructor(problems: { key: string; message: string }[]) {
    super(problems.map((p) => (p.key ? `${p.key}: ${p.message}` : p.message)).join(" "));
    this.problems = problems;
  }
}

/** One setting's change: what it was and what it becomes. */
export interface Change {
  key: string;
  label: string;
  from: unknown;
  to: unknown;
  restart: boolean;
}

/** What a caller asks for: values to set, and settings to put back to their default. */
export interface Edit {
  set?: Record<string, unknown>;
  reset?: string[];
}

export interface SettingState {
  def: SettingDef;
  value: unknown;
  /** Whether the user (or the import) set it; false means the default applies. */
  isSet: boolean;
  updatedAt: string | null;
}

export interface HistoryEntry {
  id: number;
  key: string;
  from: unknown;
  to: unknown;
  at: string;
  by: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS settings_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL,
  old_value TEXT,
  new_value TEXT,
  changed_at TEXT NOT NULL,
  changed_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS settings_history_key ON settings_history (key);
CREATE TABLE IF NOT EXISTS settings_meta (
  name TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

/** The user data directory's database file, shared with the tracker. */
export const settingsDb = (dataDir: string): string => join(dataDir, "otium.db");

export class Settings implements SettingsReader {
  readonly #db: DatabaseSync;
  readonly #now: () => Date;

  private constructor(db: DatabaseSync, now: () => Date) {
    this.#db = db;
    this.#now = now;
  }

  /** Opens (creating if needed) the settings in the otium.db of a user data directory. Throws when the file cannot be opened. */
  static open(dataDir: string, now: () => Date = () => new Date()): Settings {
    mkdirSync(dataDir, { recursive: true });
    return Settings.#at(settingsDb(dataDir), now);
  }

  /** Settings kept in memory only, for tests and the one-off checks. */
  static memory(now: () => Date = () => new Date()): Settings {
    return Settings.#at(":memory:", now);
  }

  static #at(file: string, now: () => Date): Settings {
    try {
      const db = new DatabaseSync(file);
      db.exec("PRAGMA busy_timeout = 10000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      db.exec(SCHEMA);
      return new Settings(db, now);
    } catch (error) {
      throw new SettingsError([{ key: "", message: `Cannot open the settings ${file}: ${errorMessage(error)}` }]);
    }
  }

  close(): void {
    this.#db.close();
  }

  #rows(): Map<string, { value: unknown; updatedAt: string }> {
    const rows = this.#db.prepare("SELECT key, value, updated_at FROM settings").all() as { key: string; value: string; updated_at: string }[];
    const out = new Map<string, { value: unknown; updatedAt: string }>();
    for (const r of rows) {
      const def = definition(r.key);
      if (def) out.set(r.key, { value: upgraded(def, JSON.parse(r.value)), updatedAt: r.updated_at });
    }
    return out;
  }

  /** The effective value of a setting: what was set, else its default. Throws on a key that is no setting. */
  get(key: string): unknown {
    const def = mustDefine(key);
    const row = this.#db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row ? upgraded(def, JSON.parse(row.value)) : def.default;
  }

  /** Every setting with its effective value, in the order of the definitions. */
  list(): SettingState[] {
    const rows = this.#rows();
    return DEFINITIONS.map((def) => {
      const row = rows.get(def.key);
      return { def, value: row ? row.value : def.default, isSet: row !== undefined, updatedAt: row?.updatedAt ?? null };
    });
  }

  /** One document in the YAML file's own shape, defaults under what was set. */
  document(name: DocumentName): Record<string, unknown> {
    return buildDocument(name, this.#effective());
  }

  /** The environment variables the services get: those settings that were set, as text (a list comma-joined). */
  env(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const { def, value, isSet } of this.list()) {
      if (def.document !== "env" || !isSet || def.env === undefined) continue;
      out[def.env] = Array.isArray(value) ? value.join(",") : String(value);
    }
    return out;
  }

  #effective(): Map<string, unknown> {
    const rows = this.#rows();
    return new Map(DEFINITIONS.map((d) => [d.key, rows.has(d.key) ? rows.get(d.key)?.value : d.default]));
  }

  /**
   * What `edit` would change, after the same validation a save makes: each value must suit its
   * setting, and the documents it touches must load as the loaders load them. Throws SettingsError
   * naming every problem; an edit that changes nothing gives an empty list.
   */
  plan(edit: Edit): Change[] {
    const before = this.#effective();
    const after = new Map(before);
    const problems: { key: string; message: string }[] = [];
    const touched = new Set<string>();
    for (const [key, raw] of Object.entries(edit.set ?? {})) {
      const def = definition(key);
      if (!def) {
        problems.push({ key, message: "is no setting." });
        continue;
      }
      const checked = normalise(def, upgraded(def, raw));
      if (!checked.ok) problems.push({ key, message: checked.message });
      else {
        after.set(key, checked.value);
        touched.add(key);
      }
    }
    for (const key of edit.reset ?? []) {
      const def = definition(key);
      if (!def) problems.push({ key, message: "is no setting." });
      else {
        after.set(key, def.default);
        touched.add(key);
      }
    }
    for (const key of touched) {
      const def = mustDefine(key);
      const message = def.check?.(after.get(key), (k) => after.get(k)) ?? null;
      if (message) problems.push({ key, message });
    }
    problems.push(...documentProblems(before, after, touched));
    if (problems.length > 0) throw new SettingsError(problems);
    const changes: Change[] = [];
    for (const key of touched) {
      const def = mustDefine(key);
      const from = before.get(key);
      const to = after.get(key);
      const resetting = (edit.reset ?? []).includes(key);
      if (same(from, to) && !(resetting && this.isSet(key))) continue;
      changes.push({ key, label: def.label, from, to, restart: def.restart === true });
    }
    return changes;
  }

  /** Whether a setting was set (not just defaulted). */
  isSet(key: string): boolean {
    return this.#db.prepare("SELECT 1 FROM settings WHERE key = ?").get(key) !== undefined;
  }

  /** Applies `edit` after the checks of plan(), recording each change in the history under `by`. Returns the changes; throws SettingsError and changes nothing when anything is refused. */
  apply(edit: Edit, by: string): Change[] {
    const changes = this.plan(edit);
    if (changes.length === 0) return changes;
    const at = this.#now().toISOString();
    const resets = new Set(edit.reset ?? []);
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      for (const c of changes) {
        const old = this.#db.prepare("SELECT value FROM settings WHERE key = ?").get(c.key) as { value: string } | undefined;
        if (resets.has(c.key)) this.#db.prepare("DELETE FROM settings WHERE key = ?").run(c.key);
        else this.#db.prepare("INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by").run(c.key, JSON.stringify(c.to), at, by);
        this.#db.prepare("INSERT INTO settings_history (key, old_value, new_value, changed_at, changed_by) VALUES (?, ?, ?, ?, ?)").run(c.key, old?.value ?? null, JSON.stringify(c.to), at, by);
      }
      this.#db.exec("COMMIT");
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
    return changes;
  }

  /** Sets one setting; see apply(). */
  set(key: string, value: unknown, by: string): Change[] {
    return this.apply({ set: { [key]: value } }, by);
  }

  /** Puts one setting back to its default; see apply(). */
  reset(key: string, by: string): Change[] {
    return this.apply({ reset: [key] }, by);
  }

  /** The newest changes first, of one setting or of all. */
  history(key?: string, limit = 50): HistoryEntry[] {
    const rows = (key === undefined
      ? this.#db.prepare("SELECT * FROM settings_history ORDER BY id DESC LIMIT ?").all(limit)
      : this.#db.prepare("SELECT * FROM settings_history WHERE key = ? ORDER BY id DESC LIMIT ?").all(key, limit)) as {
      id: number;
      key: string;
      old_value: string | null;
      new_value: string | null;
      changed_at: string;
      changed_by: string;
    }[];
    return rows.map((r) => ({ id: r.id, key: r.key, from: r.old_value === null ? null : JSON.parse(r.old_value), to: r.new_value === null ? null : JSON.parse(r.new_value), at: r.changed_at, by: r.changed_by }));
  }

  /** A note kept with the settings, such as which file was imported when; null when unset. */
  meta(name: string): string | null {
    return (this.#db.prepare("SELECT value FROM settings_meta WHERE name = ?").get(name) as { value: string } | undefined)?.value ?? null;
  }

  /** Keeps a note with the settings. */
  setMeta(name: string, value: string): void {
    this.#db.prepare("INSERT INTO settings_meta (name, value) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET value = excluded.value").run(name, value);
  }
}

const upgraded = (def: SettingDef, value: unknown): unknown => def.upgrade?.(value) ?? value;

function mustDefine(key: string): SettingDef {
  const def = definition(key);
  if (!def) throw new SettingsError([{ key, message: "is no setting." }]);
  return def;
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** One document in the YAML file's shape from the effective values; a null of an absent-when-null setting is left out. */
function buildDocument(name: DocumentName, values: Map<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const def of DEFINITIONS) {
    if (def.document !== name) continue;
    const value = values.get(def.key);
    if (value === null && def.absentWhenNull) continue;
    let at = out;
    for (const part of def.path.slice(0, -1)) {
      const next = at[part];
      at = (typeof next === "object" && next !== null ? next : (at[part] = {})) as Record<string, unknown>;
    }
    at[def.path[def.path.length - 1] as string] = value;
  }
  if (name === "search") {
    const boards = out["job_boards"] as { keywords?: string[] } | undefined;
    if (boards && (boards.keywords ?? []).length === 0) delete out["job_boards"];
    const agency = out["bundesagentur"] as { keywords?: string[] } | undefined;
    if (agency && (agency.keywords ?? []).length === 0) delete out["bundesagentur"];
  }
  return out;
}

/** The problems a document has after `after` that it did not have before: what the loaders would refuse. */
function documentProblems(before: Map<string, unknown>, after: Map<string, unknown>, touched: Set<string>): { key: string; message: string }[] {
  const names = new Set<DocumentName>();
  for (const key of touched) {
    const d = mustDefine(key).document;
    if (d !== "env") names.add(d);
  }
  const problems: { key: string; message: string }[] = [];
  for (const name of names) {
    const was = new Set(issues(name, buildDocument(name, before)));
    for (const issue of issues(name, buildDocument(name, after))) {
      if (was.has(issue)) continue;
      // An issue names a place in the document (scoring.weights: ...): it belongs to the changed setting there, when there is one.
      const at = /^([\w.]+): (.*)$/s.exec(issue);
      const key = at ? [...touched].find((k) => {
        const def = mustDefine(k);
        const path = def.path.join(".");
        return def.document === name && (path.startsWith(at[1] as string) || (at[1] as string).startsWith(path));
      }) : undefined;
      // Under the setting's own path the issue says where in it (an entry's number, say); keep that.
      const sub = key && at ? (at[1] as string).slice(mustDefine(key).path.join(".").length).replace(/^\./, "") : "";
      problems.push(key && at ? { key, message: `${sub ? `${sub}: ` : ""}${at[2]}.`.replace(/\.\.$/, ".") } : { key: "", message: `${issue}.`.replace(/\.\.$/, ".") });
    }
  }
  return problems;
}

/** The issues the loader of `name` finds in a document, one per problem; the loader's own throw, split. */
function issues(name: DocumentName, doc: Record<string, unknown>): string[] {
  try {
    if (name === "search") {
      parseSearch(doc, "search settings");
      parseBoards(doc, "search settings");
    } else if (name === "pipeline") parsePipeline(doc, "pipeline settings");
    else parseManual(doc, "company settings");
    return [];
  } catch (error) {
    return errorMessage(error).replace(/^.*? is invalid: /, "").split("; ");
  }
}
