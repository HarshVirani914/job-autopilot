// The acceptance run's result record: who ran it, with what, when, what it used, and every
// criterion with its detail. The checker's table is made from it, and a pass is what the
// verified list is built from. The night and the morning each add their criteria, so the
// record is merged across the checker's stages.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type { Criterion, Stage } from "./check.ts";

export interface ResultMeta {
  agent: string;
  agentVersion: string | null;
  model: string | null;
  effort: string | null;
  commit: string | null;
  /** ISO time the run started, from the launcher. */
  startedAt: string;
}

export interface ResultCriterion extends Criterion {
  stage: Stage;
}

export interface ResultRecord extends ResultMeta {
  schema: 1;
  live: boolean;
  endedAt: string;
  durationSeconds: number;
  /** Tokens the run used, where the pipeline counted them (the endpoint's); null when it reports none. */
  usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
  /** No criterion failed, in any stage. A skipped one (a dry run's) neither passes nor fails. */
  passed: boolean;
  criteria: ResultCriterion[];
}

/** The record in `path`, or null when the file is missing or not a result record. */
export function readResult(path: string): ResultRecord | null {
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as ResultRecord;
    return record.schema === 1 && Array.isArray(record.criteria) ? record : null;
  } catch {
    return null;
  }
}

/**
 * The record after a stage: the stage's criteria replace the same stage's earlier ones (a
 * check run again), the other stage's stay. Times come from `now`, so a test fixes them.
 */
export function mergeResult(
  previous: ResultRecord | null,
  meta: ResultMeta,
  run: { live: boolean; usage: ResultRecord["usage"] },
  stage: Stage,
  criteria: Criterion[],
  now: Date,
): ResultRecord {
  const kept = (previous?.criteria ?? []).filter((c) => c.stage !== stage);
  const all: ResultCriterion[] = [...kept, ...criteria.map((c) => ({ ...c, stage }))];
  const started = Date.parse(meta.startedAt);
  return {
    schema: 1,
    ...meta,
    live: run.live,
    endedAt: now.toISOString(),
    durationSeconds: Number.isFinite(started) ? Math.max(0, Math.round((now.getTime() - started) / 1000)) : 0,
    usage: run.usage,
    passed: all.every((c) => c.status !== "fail"),
    criteria: all,
  };
}

/** Writes the record as JSON, creating the folder. */
export function writeResult(path: string, record: ResultRecord): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(record, null, 2)}\n`);
}

/** The file name a kept result gets: the date, the agent and the model, safe for a path. */
export function resultFileName(record: ResultRecord): string {
  const safe = (s: string): string => s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
  return `${record.endedAt.slice(0, 10)}-${safe(record.agent)}-${safe(record.model ?? "unknown")}.json`;
}
