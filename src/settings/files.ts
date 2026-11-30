// The settings and the files they came from: the one-time import of search.yml, pipeline.yml,
// companies.yml and autopilot.env at the first start, and the export that writes them back out for
// sharing or backup. Never deletes or changes the files it reads; the store is the source of truth
// once imported (docs/adr/0002-settings-in-the-user-database.md).

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse, stringify } from "yaml";

import { EnvFile } from "../cli/envfile.ts";
import { writeFileAtomic } from "../files/atomic.ts";
import { errorMessage } from "../util/error.ts";
import { DEFINITIONS, type SettingDef } from "./definitions.ts";
import { SettingsError, type Settings } from "./store.ts";
import type { DocumentName } from "./source.ts";

/** The files a first start imports; a file that does not exist is skipped. */
export interface ImportFiles {
  search?: string;
  pipeline?: string;
  companies?: string;
  env?: string;
}

export interface ImportReport {
  /** The settings set from the files. */
  imported: string[];
  /** Values the files hold that no setting accepts, with why. */
  refused: { key: string; message: string }[];
  /** Keys of the files that are no setting (an older file's, or one the store does not keep). */
  ignored: string[];
  /** The files read. */
  files: string[];
}

const OLD_NAMES: Record<string, string> = { AUTOPILOT_MODEL_API: "AUTOPILOT_LISA_API", AUTOPILOT_MODEL_MODELS: "AUTOPILOT_LISA_MODELS", AUTOPILOT_MODEL_VISION_MODELS: "AUTOPILOT_LISA_VISION_MODELS" };

/** The value of a setting as an environment variable's text gives it. */
export function fromText(def: SettingDef, text: string): unknown {
  switch (def.kind.type) {
    case "terms":
      return text.split(",");
    case "int":
    case "number":
      return Number(text);
    case "bool":
      return text === "true" || text === "1";
    default:
      return text;
  }
}

function valueAt(doc: unknown, path: string[]): unknown {
  let at = doc;
  for (const part of path) {
    if (typeof at !== "object" || at === null || !(part in at)) return undefined;
    at = (at as Record<string, unknown>)[part];
  }
  return at;
}

/**
 * Imports the settings the given files hold, as `by`; a setting already set is replaced only when
 * `overwrite`. Values that are refused are reported and the rest still imported. Throws when a YAML
 * file cannot be read or parsed.
 */
export function importFiles(settings: Settings, files: ImportFiles, by: string, overwrite = true): ImportReport {
  const report: ImportReport = { imported: [], refused: [], ignored: [], files: [] };
  const candidates: Record<string, unknown> = {};
  for (const name of ["search", "pipeline", "companies"] as const satisfies readonly DocumentName[]) {
    const path = files[name];
    if (path === undefined || !existsSync(path)) continue;
    report.files.push(path);
    let doc: unknown;
    try {
      doc = parse(readFileSync(path, "utf8")) ?? {};
    } catch (error) {
      throw new SettingsError([{ key: "", message: `Cannot read ${path}: ${errorMessage(error)}` }]);
    }
    const defs = DEFINITIONS.filter((d) => d.document === name);
    for (const def of defs) {
      let value = valueAt(doc, def.path);
      if (value === undefined) continue;
      if (value === null && (def.absentWhenNull || (name === "companies" && def.key === "companies.companies"))) value = def.absentWhenNull ? undefined : [];
      if (value === undefined) continue;
      candidates[def.key] = value;
    }
    if (typeof doc === "object" && doc !== null) {
      const known = new Set(defs.map((d) => d.path[0]));
      for (const top of Object.keys(doc)) if (!known.has(top)) report.ignored.push(`${name}: ${top}`);
    }
  }
  if (files.env !== undefined && existsSync(files.env)) {
    report.files.push(files.env);
    const values = new EnvFile(files.env).values();
    const known = new Set(DEFINITIONS.flatMap((d) => (d.env ? [d.env, OLD_NAMES[d.env]] : [])));
    for (const def of DEFINITIONS) {
      if (def.document !== "env" || def.env === undefined) continue;
      const text = values[def.env] ?? (OLD_NAMES[def.env] ? values[OLD_NAMES[def.env] as string] : undefined);
      if (text !== undefined && text !== "") candidates[def.key] = fromText(def, text);
    }
    for (const key of Object.keys(values)) if (!known.has(key)) report.ignored.push(`autopilot.env: ${key}`);
  }
  if (!overwrite) for (const key of Object.keys(candidates)) if (settings.isSet(key)) delete candidates[key];
  try {
    settings.apply({ set: candidates }, by);
    report.imported = Object.keys(candidates);
  } catch (error) {
    if (!(error instanceof SettingsError)) throw error;
    // One value was refused: take the others one at a time, so a single bad value does not lose the rest.
    for (const [key, value] of Object.entries(candidates)) {
      try {
        settings.apply({ set: { [key]: value } }, by);
        report.imported.push(key);
      } catch (inner) {
        if (!(inner instanceof SettingsError)) throw inner;
        report.refused.push({ key, message: inner.message });
      }
    }
  }
  return report;
}

/** Imports each file the first time it is seen, and notes it, so a later start never imports it again. */
export function firstStart(settings: Settings, files: ImportFiles): ImportReport | null {
  const fresh: ImportFiles = {};
  for (const name of ["search", "pipeline", "companies", "env"] as const) {
    const path = files[name];
    if (path !== undefined && existsSync(path) && settings.meta(`imported:${name}`) === null) fresh[name] = path;
  }
  if (Object.keys(fresh).length === 0) return null;
  // Whatever was set before the files were first seen stays: the files only fill in what is still the default.
  const report = importFiles(settings, fresh, "import", false);
  for (const name of Object.keys(fresh)) settings.setMeta(`imported:${name}`, new Date().toISOString());
  return report;
}

const HEADER = "# Written by `otium settings export`. Otium keeps these settings in its own database;\n# this file is for sharing or backup, and `otium settings import` reads it back.\n";

/** The files `otium settings export` writes, by name, from what is set now (secrets are never in them). */
export function exportFiles(settings: Settings): Record<string, string> {
  const out: Record<string, string> = {
    "search.yml": HEADER + stringify(settings.document("search"), { lineWidth: 0 }),
    "pipeline.yml": HEADER + stringify(settings.document("pipeline"), { lineWidth: 0 }),
    "companies.yml": HEADER + stringify(settings.document("companies"), { lineWidth: 0 }),
  };
  const env = Object.entries(settings.env()).map(([k, v]) => `${k}=${v}`);
  out["autopilot.env"] = `${HEADER}${env.join("\n")}${env.length ? "\n" : ""}`;
  return out;
}

/** Writes the export into `dir`, replacing files of the same names; returns the paths written. */
export function writeExport(settings: Settings, dir: string): string[] {
  mkdirSync(dir, { recursive: true });
  return Object.entries(exportFiles(settings)).map(([name, text]) => {
    const path = join(dir, name);
    writeFileAtomic(path, text);
    return path;
  });
}
