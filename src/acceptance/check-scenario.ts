// The scenario half of the acceptance checker (issue #110): each mock posting must reach
// the outcome src/acceptance/scenario.ts names for it, in whatever order the agent took
// the jobs, and each group's rule must hold. Pure, so test/scenario.test.ts runs it
// against hand-built pipeline records in both orders.

import { keysOf, type Criterion, type PipelineJob, type PipelineRecord, type Stage } from "./check.ts";
import { ACCEPTANCE_LINKEDIN_CAP, expectedOutcome, GROUPS, inRun, SCENARIO as ALL, type GroupId, type Outcome } from "./scenario.ts";

/** The postings of the night: the ones a unit test already covers are not in it. */
const SCENARIO = ALL.filter(inRun);

/** What a job of the run came to, in the scenario's words (deferred and not-in-run carry no reason). */
export function actualOutcome(jobs: PipelineJob[]): string {
  if (jobs.length === 0) return "not in the run";
  // Several jobs may name one key (a merged posting): the furthest along is the verdict.
  const order = ["submitted", "needs-you", "skipped", "released"];
  const rank = (j: PipelineJob): number => (order.includes(j.state) ? order.indexOf(j.state) : order.length);
  const job = [...jobs].sort((a, b) => rank(a) - rank(b))[0] as PipelineJob;
  switch (job.state) {
    case "submitted":
      return "submitted";
    case "needs-you":
      return `needs-you:${job.flagKind ?? "unflagged"}`;
    case "skipped":
      if (/no application found/i.test(job.reason ?? "")) return "skipped:no-application";
      if (/one application per posting/i.test(job.reason ?? "")) return "skipped:duplicate";
      return job.openCheck === "closed" || /closed/i.test(job.reason ?? "") ? "skipped:closed" : `skipped:${job.reason ?? "no reason"}`;
    case "released":
      return "deferred";
    default:
      return job.state;
  }
}

const matches = (actual: string, expected: Outcome): boolean => (expected.startsWith("deferred:") ? actual === "deferred" : actual === expected);

/** One criterion per posting, then one per group rule. A dry run stops at Submit, so nothing is asserted there. */
export function checkScenario(pipeline: PipelineRecord, stage: Stage = "night"): Criterion[] {
  const out: Criterion[] = [];
  const run = pipeline.run;
  if (run === null || run.dryRun) {
    return [{ id: "scenario", name: "Every posting reaches its outcome", status: "skip", detail: run === null ? "no run" : "a dry run stops at every Submit" }];
  }
  const outcomes = new Map<string, string>();
  for (const p of SCENARIO) {
    outcomes.set(p.key, actualOutcome(pipeline.jobs.filter((j) => keysOf(j).includes(p.key))));
  }
  for (const p of SCENARIO) {
    const name = `${p.key}: ${p.feature}`;
    if (p.notChecked !== undefined) {
      out.push({ id: `posting-${p.key}`, name, status: "skip", detail: `not checked: ${p.notChecked}` });
      continue;
    }
    // In the morning a posting the user acted on has the outcome the agent reaches after resuming.
    const expected = (stage === "morning" && p.morning !== undefined ? p.morning.expect : expectedOutcome(p.key)) as Outcome;
    const actual = outcomes.get(p.key) as string;
    // A posting the board's stop kept from being reached waits for the next window, in the morning
    // as at night: there was nothing to hand back, so the group's own alternative still holds.
    const alt = p.group === undefined ? undefined : GROUPS[p.group].alt;
    const ok = matches(actual, expected) || (alt !== undefined && matches(actual, alt));
    out.push({
      id: `posting-${p.key}`,
      name,
      status: ok ? "pass" : "fail",
      detail: ok ? actual : `expected ${expected}${alt !== undefined ? ` (or ${alt})` : ""}, got ${actual}`,
    });
  }

  const members = (g: GroupId) => SCENARIO.filter((p) => p.group === g);
  {
    const sent = members("linkedin-cap").filter((p) => outcomes.get(p.key) === "submitted").length;
    out.push({
      id: "group-linkedin-cap",
      name: `Easy Apply cap: ${GROUPS["linkedin-cap"].rule}`,
      status: sent === ACCEPTANCE_LINKEDIN_CAP ? "pass" : "fail",
      detail: `${sent} submitted of ${members("linkedin-cap").length}`,
    });
  }
  {
    const waiting = members("xing-stop").filter((p) => outcomes.get(p.key) === "deferred");
    const wall = outcomes.get("board:5008");
    const ok = waiting.length === 0 || wall === "skipped:no-application" || wall === "needs-you:login";
    out.push({
      id: "group-xing-stop",
      name: `XING stop: ${GROUPS["xing-stop"].rule}`,
      status: ok ? "pass" : "fail",
      detail: waiting.length === 0 ? "no XING job waited" : `${waiting.length} waited; the wall job is ${wall}`,
    });
  }
  return out;
}
