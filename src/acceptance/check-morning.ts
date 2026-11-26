// The morning criterion of the acceptance checker (issue #110, section 3): every step the
// user's morning took (src/acceptance/morning.ts) went through. The jobs' outcomes after
// the agent resumed are the scenario's `morning` entries (check-scenario.ts, stage morning).

import { existsSync, readFileSync } from "node:fs";

import type { Criterion } from "./check.ts";
import type { MorningStep } from "./morning.ts";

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
