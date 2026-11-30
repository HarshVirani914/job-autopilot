// Where a config loader reads its values from: the settings store (a SettingsReader, what every
// running process uses) or the path of a YAML file (what the first-start import and the tests seed
// from). Owns the type and the file read; the store itself is in store.ts.

import { readFileSync } from "node:fs";

import { parse } from "yaml";

/** The documents the settings make up; each is the shape of one YAML file the loaders accept. */
export const DOCUMENTS = ["search", "pipeline", "companies"] as const;
export type DocumentName = (typeof DOCUMENTS)[number];

/** The read side of the settings store. */
export interface SettingsReader {
  /** The effective value of one document in the YAML file's own shape (defaults under what the user set). */
  document(name: DocumentName): Record<string, unknown>;
}

/** A SettingsReader, or the path of a YAML file in the same shape. */
export type ConfigSource = string | SettingsReader;

/** The document `source` holds, and where it came from, for error messages. Throws what the file read or parse throws. */
export function readDocument(source: ConfigSource, name: DocumentName, kind: string): { doc: unknown; where: string } {
  if (typeof source === "string") return { doc: parse(readFileSync(source, "utf8")) ?? {}, where: `${kind} ${source}` };
  return { doc: source.document(name), where: `${kind} settings` };
}
