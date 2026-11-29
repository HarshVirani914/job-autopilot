// The overnight submit gate (spec user stories 27 and 28): a drafted job is released for
// applying unattended only when its fit verdict is apply with no must-have missing, its
// truth and ATS checks passed, and it needed no critical new text. Every other job is
// queued for the user with the reasons and written to their tracker as Queued (channel
// autopilot). Whether each screening question has an approved answer is checked later,
// while applying.

import type { Draft, RunStore } from "../pipeline/store.ts";
import type { CvResult } from "../tailoring/cv.ts";
import type { FitRecord } from "../tailoring/fit.ts";
import { writeQueued } from "../tracker/tracker.ts";

export interface GateOutcome {
  id: string;
  /** released or queued; drafted when the tracker could not be written. */
  state: "released" | "queued" | "drafted";
  /** Why the job is held for the user; empty for a released job. */
  reasons: string[];
  /** For a queued job: written, or dry-run when the run leaves the tracker alone. */
  tracker: "written" | "dry-run" | null;
  error: string | null;
}

/** The overnight rule for one draft: the reasons it fails, none when it passes. */
export function gateReasons(draft: Draft): string[] {
  const reasons: string[] = [];
  const fit = draft.fit as FitRecord | null;
  if (!fit) {
    reasons.push("no fit verdict recorded");
  } else {
    if (fit.verdict !== "apply") {
      reasons.push(`fit verdict ${fit.verdict}: ${fit.reason}${fit.fixFirst ? ` (fix first: ${fit.fixFirst})` : ""}`);
    }
    if (fit.missing.length > 0) reasons.push(`missing must-haves: ${fit.missing.join("; ")}`);
  }

  // finish_draft already demands both checks passed; the gate does not trust that alone.
  const latest = new Map(draft.commands.map((c) => [c.command, c]));
  const truth = latest.get("check-truth");
  const report = (truth?.result["truth"] ?? null) as CvResult["truth"];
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

/**
 * Gates every drafted job of the running run. Each job is decided in its own
 * transaction, so two server processes never gate one job twice. A queued job is
 * written to the tracker before it moves; when the tracker script fails the job stays
 * drafted and a later call tries again. A LinkedIn-only posting is gated like any other
 * (#71): it is applied to through Easy Apply when it is released.
 */
export function gateJobs(store: RunStore, dataDir: string): GateOutcome[] {
  const run = store.lookup.runningIn("tailoring", "applying");
  const drafted = store.jobs.inRun(run.id).filter((j) => j.state === "drafted");
  const outcomes: GateOutcome[] = [];
  for (const job of drafted) {
    const { id } = job;
    const outcome = store.transaction((): GateOutcome | undefined => {
      if (store.jobs.jobState(id) !== "drafted") return undefined;
      const draft = store.drafts.draft(id);
      if (!draft) return { id, state: "drafted", reasons: [], tracker: null, error: "no draft recorded" };
      const reasons = gateReasons(draft);
      if (reasons.length === 0) {
        store.jobs.moveJob(id, "released");
        return { id, state: "released", reasons, tracker: null, error: null };
      }
      const reason = reasons.join("; ");
      if (run.dryRun) {
        store.jobs.moveJob(id, "queued", reason);
        return { id, state: "queued", reasons, tracker: "dry-run", error: null };
      }
      const fm = draft.frontMatter ?? {};
      const error = writeQueued(dataDir, {
        company: String(fm["company"] ?? ""),
        role: String(fm["role"] ?? ""),
        folder: `applications/${draft.app}`,
        url: typeof fm["url"] === "string" ? fm["url"] : null,
        verdict: (draft.fit as FitRecord | null)?.verdict ?? null,
        note: `Queued by autopilot: ${reason}`,
      });
      if (error) return { id, state: "drafted", reasons, tracker: null, error };
      store.jobs.moveJob(id, "queued", reason);
      return { id, state: "queued", reasons, tracker: "written", error: null };
    });
    if (outcome) outcomes.push(outcome);
  }
  return outcomes;
}
