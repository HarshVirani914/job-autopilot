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

/** Why the band does not let a job go on by itself. */
function bandReason(m: Match, search: SearchConfig): string {
  const { applyFrom, askFrom } = search.match;
  const over = m.withinTolerance ? null : `${counted(m.mustHaves.missing.length)}, more than the ${m.tolerance} you tolerate`;
  if (m.band === "skip") return `match ${m.percent}% is below the ask band (${askFrom}); ${over}`;
  const standing =
    m.percent >= applyFrom
      ? `match ${m.percent}%`
      : m.percent >= askFrom
        ? `match ${m.percent}% is in the ask band (${askFrom} to ${applyFrom - 1})`
        : `match ${m.percent}% is below the ask band (${askFrom}), but within the ${m.tolerance} missing must-haves you tolerate`;
  const missing = m.mustHaves.missing.length > 0 ? `missing must-haves: ${m.mustHaves.missing.join("; ")}` : null;
  return [standing, over, missing].filter((s) => s !== null).join("; ");
}

export interface Judged {
  action: "release" | "ask" | "skip";
  reasons: string[];
}

/**
 * What becomes of a tailored job by its fit and match; `checks` are the reasons what was built
 * may not go out unattended. Only a named dealbreaker or the skip band skips it by itself.
 */
export function judge(fit: Fit, match: Match, checks: string[], search: SearchConfig): Judged {
  if (fit.dealbreaker) return { action: "skip", reasons: [`dealbreaker ${DEALBREAKER_WORDS[fit.dealbreaker]}: ${fit.reason}`] };
  if (fit.verdict === "skip") return { action: "ask", reasons: [`the fit check would skip it without naming a dealbreaker: ${fit.reason}`, bandReason(match, search), ...checks] };
  if (match.band === "skip") return { action: "skip", reasons: [bandReason(match, search)] };
  const reasons = [
    ...(match.band === "ask" ? [bandReason(match, search)] : []),
    ...(fit.verdict === "fix-first" ? [`fit verdict fix-first: ${fit.reason}${fit.fixFirst ? ` (fix first: ${fit.fixFirst})` : ""}`] : []),
    ...checks,
  ];
  return { action: reasons.length > 0 ? "ask" : "release", reasons };
}
