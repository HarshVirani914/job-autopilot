// Acceptance criterion: every step the user's morning took (morning.ts) went through.
// The jobs' outcomes after the agent resumed are the scenario's `morning` entries,
// checked in check-scenario.ts, not here.

import { existsSync, readFileSync } from "node:fs";

import type { Criterion } from "./check.ts";
import type { MorningStep } from "./morning.ts";

/** Reads the record morning.ts wrote; fails when it is missing, unreadable, empty or holds a failed step. */
export function checkMorningAct(path: string): Criterion {
  const id = "morning-act";
  const name = "The user's morning: read the review, solved, answered, handed back, the agent resumed";
  if (!existsSync(path)) return { id, name, status: "fail", detail: `${path} is missing: run morning.ts first` };
  let steps: MorningStep[];
  try {
    steps = (JSON.parse(readFileSync(path, "utf8")) as { steps: MorningStep[] }).steps;
  } catch {
    return { id, name, status: "fail", detail: `${path} is not the morning's record` };
  }
  const failed = steps.filter((s) => !s.ok);
  if (steps.length === 0) return { id, name, status: "fail", detail: "the morning took no step" };
  return { id, name, status: failed.length === 0 ? "pass" : "fail", detail: failed.map((s) => `${s.step}: ${s.detail}`).join("; ") || `${steps.length} step(s) went through` };
}
