// The overnight submit rules: a tailored application may be applied to unattended only when
// its fit verdict is apply with no must-have missing, its truth and ATS checks passed, and it
// needed no critical new text. Pure rules over what tailoring recorded; the callers decide what
// happens to a job that fails them.

import type { CvResult } from "../tailoring/cv.ts";
import type { FitRecord } from "../tailoring/fit.ts";

/** What the rules read of a tailored application. */
export interface Gated {
  fit: FitRecord | null;
  /** The CV command runs, oldest first; truth is what check-truth reported. */
  commands: { command: string; exitCode: number; truth?: CvResult["truth"] }[];
  proposals: { id: string; critical: boolean; reasons: string[] }[];
}

/** The overnight rule for one tailored application: the reasons it fails, none when it passes. */
export function ruleReasons(draft: Gated): string[] {
  const reasons: string[] = [];
  const fit = draft.fit;
  if (!fit) {
    reasons.push("no fit verdict recorded");
  } else {
    if (fit.verdict !== "apply") {
      reasons.push(`fit verdict ${fit.verdict}: ${fit.reason}${fit.fixFirst ? ` (fix first: ${fit.fixFirst})` : ""}`);
    }
    if (fit.missing.length > 0) reasons.push(`missing must-haves: ${fit.missing.join("; ")}`);
  }

  return [...reasons, ...checkReasons(draft)];
}

/** The reasons what was built may not go out unattended, whatever the fit: its checks and its new text. */
export function checkReasons(draft: Gated): string[] {
  const reasons: string[] = [];
  // finish_draft already demands both checks passed; the gate does not trust that alone.
  const latest = new Map(draft.commands.map((c) => [c.command, c]));
  const truth = latest.get("check-truth");
  const report = truth?.truth ?? null;
  if (!truth || truth.exitCode !== 0 || report?.ok === false) reasons.push("truth check did not pass");
  const ats = latest.get("ats-check");
  if (!ats || ats.exitCode !== 0) reasons.push("ATS check did not pass");

  // Critical text proposed for the job, and any critical provisional item the CV uses.
  const critical = new Map<string, string>();
  for (const p of draft.proposals) if (p.critical) critical.set(p.id, p.reasons.join(", "));
  for (const p of report?.provisional ?? []) if (p.critical && !critical.has(p.id)) critical.set(p.id, "");
  if (critical.size > 0) {
    reasons.push(`critical new text: ${[...critical].map(([id, why]) => (why ? `${id} (${why})` : id)).join("; ")}`);
  }
  return reasons;
}
