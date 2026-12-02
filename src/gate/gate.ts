// The overnight submit gate of the current pipeline: a drafted job that passes the rules is
// released for applying. Every other job is queued for the user with the reasons and written
// to their tracker as Queued (channel autopilot). Whether each screening question has an
// approved answer is checked later, while applying.

import type { Draft, RunStore } from "../pipeline/store.ts";
import type { CvResult } from "../tailoring/cv.ts";
import type { FitRecord } from "../tailoring/fit.ts";
import { writeQueued } from "../tracker/tracker.ts";
import { ruleReasons, type Gated } from "./rules.ts";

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

const gated = (draft: Draft): Gated => ({
  fit: draft.fit as FitRecord | null,
  commands: draft.commands.map((c) => ({ command: c.command, exitCode: c.exitCode, truth: (c.result["truth"] ?? null) as CvResult["truth"] })),
  proposals: draft.proposals,
});

/** The overnight rule for one draft: the reasons it fails, none when it passes. */
export const gateReasons = (draft: Draft): string[] => ruleReasons(gated(draft));

/**
 * Gates every drafted job of the running run. Each job is decided in its own
 * transaction, so two server processes never gate one job twice. A queued job is
 * written to the tracker before it moves; when the tracker script fails the job stays
 * drafted and a later call tries again. A LinkedIn-only posting is gated like any other:
 * it is applied to through Easy Apply when it is released.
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
