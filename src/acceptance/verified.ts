// The agents and models a full acceptance run passed on (issue #110, section 7): the
// maintainers run it before each release and put the passes in verified.json, which the
// free check and the agent report (#109) read, so the badge costs the user nothing.

import { existsSync, readFileSync, writeFileSync } from "node:fs";

import type { ResultRecord } from "./result.ts";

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

/** Why a result may not be added to the list, or null: only a full live run (night and morning) with every criterion passed counts. */
export function notVerifiable(record: ResultRecord): string | null {
  if (!record.live) return "it was a dry run; only a live run is verified.";
  if (!record.passed) return `${record.criteria.filter((c) => c.status === "fail").length} criterion/criteria failed.`;
  if (!record.criteria.some((c) => c.stage === "morning")) return "it has no morning stage; the full run (night and morning) is what is verified.";
  return null;
}

/**
 * `record` added to the list in `path`: a later pass of the same agent, version, model and effort
 * replaces the earlier one, the rest stay. Returns the entry, or throws with the reason.
 */
export function appendVerified(path: string, record: ResultRecord): VerifiedEntry {
  const why = notVerifiable(record);
  if (why !== null) throw new Error(`Not added to the verified list: ${why}`);
  const entry: VerifiedEntry = {
    agent: record.agent,
    agentVersion: record.agentVersion,
    model: record.model,
    effort: record.effort,
    commit: record.commit,
    date: record.endedAt.slice(0, 10),
    durationSeconds: record.durationSeconds,
  };
  const same = (e: VerifiedEntry): boolean => e.agent === entry.agent && (e.agentVersion ?? null) === entry.agentVersion && (e.model ?? null) === entry.model && (e.effort ?? null) === entry.effort;
  const list = [...readVerified(path).filter((e) => !same(e)), entry];
  writeFileSync(path, `${JSON.stringify({ verified: list }, null, 2)}\n`);
  return entry;
}
