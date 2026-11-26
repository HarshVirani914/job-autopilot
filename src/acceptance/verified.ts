// The agents and models a full acceptance run passed on (issue #110, section 7): the
// maintainers run it before each release and put the passes in verified.json, which the
// free check and the agent report (#109) read, so the badge costs the user nothing.

import { existsSync, readFileSync } from "node:fs";

export interface VerifiedEntry {
  agent: string;
  agentVersion: string | null;
  model: string | null;
  effort: string | null;
  commit: string | null;
  /** The day it passed, YYYY-MM-DD. */
  date: string;
  durationSeconds: number;
}

/** The list in `path`; empty when the file is missing or not a list (never an error: the badge is a note). */
export function readVerified(path: string): VerifiedEntry[] {
  if (!existsSync(path)) return [];
  try {
    const list = (JSON.parse(readFileSync(path, "utf8")) as { verified?: unknown }).verified;
    if (!Array.isArray(list)) return [];
    return list.filter((e): e is VerifiedEntry => typeof e === "object" && e !== null && typeof (e as VerifiedEntry).agent === "string" && typeof (e as VerifiedEntry).date === "string");
  } catch {
    return [];
  }
}

/** The latest pass for this agent and model, or undefined. A model of null matches an entry made with no model named. */
export function verifiedFor(list: VerifiedEntry[], agent: string, model: string | null): VerifiedEntry | undefined {
  return list
    .filter((e) => e.agent === agent && (e.model ?? null) === (model ?? null))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))[0];
}
