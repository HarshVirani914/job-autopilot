// How well a tailored job matches the user and what that decides: a percentage from the
// must-have rows (weighted most), the kind of role and the angle, its band, and whether the job
// goes on, waits for the user or is skipped. Owns that rule; the rows are the fit check's and
// the other parts are the sourcing score's.

import { z } from "zod";

import { DEALBREAKER_WORDS } from "../discovery/filters.ts";
import type { ScoreBreakdown } from "../discovery/scoring.ts";
import type { SearchConfig } from "../discovery/search.ts";
import type { Fit } from "./work/tailor.ts";

export const BANDS = ["apply", "ask", "skip"] as const;
export type Band = (typeof BANDS)[number];

const part = z.strictObject({ percent: z.number().int(), weight: z.number() });

export const matchShape = z.strictObject({
  percent: z.number().int(),
  band: z.enum(BANDS),
  mustHaves: part.extend({ have: z.array(z.string()), partially: z.array(z.string()), missing: z.array(z.string()) }),
  roleType: part.extend({ type: z.string() }),
  angle: part.extend({ angle: z.string().nullable() }),
  tolerance: z.number().int(),
  withinTolerance: z.boolean(),
});
export type Match = z.infer<typeof matchShape>;

const percent = (share: number): number => Math.round(share * 100);

/** The match of a job. Freshness is left out: it orders a batch and says nothing of the fit. */
export function matchOf(score: ScoreBreakdown, fit: Fit, search: SearchConfig): Match {
  const rows = (status: string): string[] => fit.mustHaves.filter((r) => r.status === status).map((r) => r.must);
  const have = rows("have");
  const partially = rows("partially");
  const missing = rows("missing");
  // A posting with no must-have row keeps what sourcing read of its requirements.
  const covered = fit.mustHaves.length === 0 ? score.mustHaves.score : (have.length + partially.length / 2) / fit.mustHaves.length;
  const w = search.weights;
  const whole = w.must_haves + w.role_type + w.angle || 1;
  const total = percent((covered * w.must_haves + score.roleType.score * w.role_type + score.angle.score * w.angle) / whole);
  const { applyFrom, askFrom, gapTolerance } = search.match;
  const withinTolerance = missing.length <= gapTolerance;
  // A job within the tolerance still counts as a match, so a low percentage alone never skips it.
  const band: Band = total >= applyFrom && withinTolerance ? "apply" : total < askFrom && !withinTolerance ? "skip" : "ask";
  const weighed = (share: number, weight: number) => ({ percent: percent(share), weight: Math.round((weight / whole) * 100) / 100 });
  return {
    percent: total,
    band,
    mustHaves: { ...weighed(covered, w.must_haves), have, partially, missing },
    roleType: { ...weighed(score.roleType.score, w.role_type), type: score.roleType.type },
    angle: { ...weighed(score.angle.score, w.angle), angle: score.angle.angle },
    tolerance: gapTolerance,
    withinTolerance,
  };
}

const counted = (n: number): string => `${n} must-have${n === 1 ? "" : "s"} missing`;

const overTolerance = (m: Match): string => `${counted(m.mustHaves.missing.length)}, more than the ${m.tolerance} you tolerate`;

const missingOf = (m: Match): string => (m.mustHaves.missing.length > 0 ? `; missing must-haves: ${m.mustHaves.missing.join("; ")}` : "");

/** Where a percentage below the apply band stands, or null at or above it. */
function belowApply(m: Match, search: SearchConfig): string | null {
  const { applyFrom, askFrom } = search.match;
  if (m.percent >= applyFrom) return null;
  if (m.percent >= askFrom) return `match ${m.percent}% is in the ask band (${askFrom} to ${applyFrom - 1})${missingOf(m)}`;
  return `match ${m.percent}% is below the ask band (${askFrom}), but within the ${m.tolerance} missing must-haves you tolerate${missingOf(m)}`;
}

export interface Judged {
  action: "release" | "ask" | "skip";
  /** Why the job is asked about or skipped, whatever the gate's switches say. */
  reasons: string[];
  /** Why the match is in the ask band, which the user's switch for that case decides. */
  askBand: string | null;
}

/**
 * What becomes of a tailored job by its fit and match; `checks` are the reasons what was built
 * may not go out unattended. Only a named dealbreaker or the skip band skips it by itself.
 */
export function judge(fit: Fit, match: Match, checks: string[], search: SearchConfig): Judged {
  const skip = (reason: string): Judged => ({ action: "skip", reasons: [reason], askBand: null });
  const asked = (reasons: string[], askBand: string | null): Judged => ({ action: reasons.length > 0 ? "ask" : "release", reasons, askBand });
  if (fit.dealbreaker) return skip(`dealbreaker ${DEALBREAKER_WORDS[fit.dealbreaker]}: ${fit.reason}`);
  if (fit.verdict === "skip") return asked([`the fit check would skip it without naming a dealbreaker: ${fit.reason}`, `match ${match.percent}%${missingOf(match)}`, ...checks], null);
  if (match.band === "skip") return skip(`match ${match.percent}% is below the ask band (${search.match.askFrom}); ${overTolerance(match)}`);
  const band = belowApply(match, search);
  const over = match.withinTolerance ? [] : [`${overTolerance(match)}${band ? "" : missingOf(match)}`];
  const fix = fit.verdict === "fix-first" ? [`fit verdict fix-first: ${fit.reason}${fit.fixFirst ? ` (fix first: ${fit.fixFirst})` : ""}`] : [];
  return asked([...over, ...fix, ...checks], band);
}
