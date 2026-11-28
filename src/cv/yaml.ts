// YAML as the CV files are written: read like js-yaml 4 (the core schema plus
// timestamps and merge keys, so an unquoted 2026-11-24 is a Date and `yes` stays text),
// written so YAML 1.1 readers take dates and yes/no as text.

import { readFileSync } from "node:fs";
import { parse, stringify } from "yaml";

export function parseYaml(text: string): unknown {
  return parse(text, { schema: "core", customTags: ["timestamp", "merge"], merge: true });
}

export function loadYaml(file: string): unknown {
  return parseYaml(readFileSync(file, "utf8"));
}

export function dumpYaml(value: unknown, lineWidth = 110): string {
  return stringify(value, { version: "1.1", lineWidth, aliasDuplicateObjects: false });
}

/** A value that YAML may have turned into a Date, as text (2026-11-24 for a date). */
export function text(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  return String(v);
}
