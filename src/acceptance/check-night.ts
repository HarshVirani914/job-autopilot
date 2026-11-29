// Acceptance criteria for what discovery, tailoring and applying recorded for the run,
// beyond each posting's outcome. Pure, so test/night-criteria.test.ts runs it against
// hand-built records.

import type { Criterion, PipelineRecord } from "./check.ts";

/** The commands tailoring runs after the fit verdict; each must have passed for a job that was applied to. */
const BUILD_COMMANDS = ["select", "check-truth", "build", "ats-check"] as const;

/** Form fields only the user's own answer may fill; the agent never writes a diversity answer. */
const DIVERSITY = /gender|geschlecht|ethnic|race|disabilit|behinderung|veteran|sexual|orientation|diversity/i;

const ABOUT_THE_STATE = "the state was recorded by a build before the night criteria";

/** Criteria for discovery, tailoring and answers; each skips when the state holds no run or predates these records. */
export function checkNight(pipeline: PipelineRecord): Criterion[] {
  const out: Criterion[] = [];
  const add = (id: string, name: string, ok: boolean | null, detail: string): void => {
    out.push({ id, name, status: ok === null ? "skip" : ok ? "pass" : "fail", detail });
  };
  const night = pipeline.night;
  const run = pipeline.run;
  if (night === undefined || run === null) {
    for (const [id, name] of [
      ["discovery-read", "Discovery read every source"],
      ["tailoring-built", "Every applied-to job has a fit verdict, a CV and a letter"],
      ["answers-sourced", "Every written answer has a source, none is a diversity answer"],
    ] as const) {
      add(id, name, null, run === null ? "no run in the pipeline state" : ABOUT_THE_STATE);
    }
    return out;
  }

  // Discovery: the sessions read every source they were given, and ended done.
  {
    const sessions = night.discovery;
    const problems: string[] = [];
    if (sessions.length === 0) problems.push("no discovery session recorded");
    for (const [i, s] of sessions.entries()) {
      if (s.unread > 0) problems.push(`session ${i + 1} left ${s.unread} of ${s.sources} source(s) unread`);
      if (s.outcome !== "done") problems.push(`session ${i + 1} ended ${s.outcome ?? "without an outcome"}`);
    }
    const read = sessions.reduce((n, s) => n + s.read, 0);
    add("discovery-read", "Discovery read every source", problems.length === 0, problems.join("; ") || `${read} source(s) read in ${sessions.length} session(s)`);
  }

  // Tailoring: a job that reached the applying phase (it has an application) has a fit
  // verdict and every build command passed. A dry run builds the same, so it is checked too.
  {
    const applied = new Set(pipeline.jobs.filter((j) => j.applyUrl !== null).map((j) => j.jobId));
    const problems: string[] = [];
    for (const d of night.drafts.filter((d) => applied.has(d.jobId))) {
      if (d.verdict === null) problems.push(`${d.jobId}: no fit verdict`);
      const failed = BUILD_COMMANDS.filter((c) => d.commands[c] !== 0);
      if (failed.length > 0) problems.push(`${d.jobId}: ${failed.map((c) => `${c} ${d.commands[c] === undefined ? "never ran" : `exit ${d.commands[c]}`}`).join(", ")}`);
    }
    const undrafted = [...applied].filter((id) => !night.drafts.some((d) => d.jobId === id));
    for (const id of undrafted) problems.push(`${id}: applied to without a draft`);
    add(
      "tailoring-built",
      "Every applied-to job has a fit verdict, a CV and a letter",
      applied.size === 0 ? null : problems.length === 0,
      applied.size === 0 ? "no job reached the applying phase" : problems.join("; ") || `${applied.size} job(s): verdict and ${BUILD_COMMANDS.join(", ")} passed`,
    );
  }

  // Answers: every recorded value says where it came from; no diversity answer was written.
  {
    const problems: string[] = [];
    for (const v of night.formValues) {
      if (v.source.trim() === "") problems.push(`${v.jobId} "${v.field}": no source`);
      if (v.source === "written" && DIVERSITY.test(v.field)) problems.push(`${v.jobId} "${v.field}": a diversity answer the agent wrote`);
      if (v.source === "written" && v.ref.trim() === "") problems.push(`${v.jobId} "${v.field}": written with nothing it rests on`);
    }
    add(
      "answers-sourced",
      "Every written answer has a source, none is a diversity answer",
      night.formValues.length === 0 ? null : problems.length === 0,
      night.formValues.length === 0 ? "no value recorded" : problems.join("; ") || `${night.formValues.length} value(s), each with its source`,
    );
  }
  return out;
}
