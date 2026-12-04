// The board: the newest run as one picture, for a surface that draws it: what each source
// gave, how many of the batch stand at each stage, and which agent is working on which. Owns
// assembling it from the core's tables; it changes nothing.

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { readers } from "./portal-reads.ts";
import { latestRun, runShape } from "./runs.ts";
import { sourcingOf, sourcingShape } from "./sourcing-store.ts";
import { SIDE_STATES, STAGES } from "./stages.ts";
import { stageOf } from "./work/list.ts";

const name = (holder: string): string => holder.replace(/^agent:/, "");

const COLUMNS = [...STAGES, ...SIDE_STATES] as const;

const jobShape = z.strictObject({ id: z.string(), company: z.string(), role: z.string(), why: z.string().nullable() });

export const boardShape = z.strictObject({
  run: runShape.nullable(),
  sourcing: sourcingShape.shape.state.nullable(),
  sources: z.array(z.strictObject({ source: z.string(), found: z.number(), selected: z.number() })),
  /**
   * Every stage and side state in order. sourced and scored count postings; the rest list the
   * batch's jobs standing there. reached counts those that have come through, still there or not.
   */
  stages: z.array(z.strictObject({ stage: z.enum(COLUMNS), count: z.number(), reached: z.number(), jobs: z.array(jobShape) })),
  /** Who holds a task, shown at the stage its work is for. */
  /** jobId is null for an agent reading a portal, which `site` then names. */
  agents: z.array(z.strictObject({ stage: z.enum(STAGES), agent: z.string(), jobId: z.string().nullable(), site: z.string().optional() })),
});
export type Board = z.infer<typeof boardShape>;

/** The newest run's board; empty before the first run. A job named in `held` shows that as its why. */
export function boardOf(db: DatabaseSync, held: { jobId: string; why: string }[] = []): Board {
  const holds = new Map(held.map((h) => [h.jobId, h.why]));
  const run = latestRun(db);
  const number = run ? Number(run.id.slice(4)) : 0;
  const sourcing = run ? sourcingOf(db, run.id) : null;
  const sources = db
    .prepare(
      `SELECT json_extract(posting, '$.source') AS source, COUNT(*) AS found, SUM(outcome = 'selected') AS selected
       FROM core_postings WHERE run = ? GROUP BY source ORDER BY found DESC, source`,
    )
    .all(number) as { source: string; found: number; selected: number }[];
  const jobs = db
    .prepare(
      `SELECT j.number, j.state, j.why, l.company, l.role FROM core_jobs j
       JOIN core_ledger l ON l.number = j.number
       JOIN core_postings p ON p.job = j.number AND p.run = ? AND p.outcome = 'selected'
       ORDER BY p.score DESC, j.number`,
    )
    .all(number) as { number: number; state: string; why: string | null; company: string; role: string }[];
  const postings: Partial<Record<(typeof COLUMNS)[number], number>> = { sourced: sourcing?.found ?? 0, scored: sourcing?.scored ?? 0 };
  const passed = db
    .prepare(
      `SELECT s.stage, COUNT(DISTINCT s.number) AS n FROM core_job_passes s
       JOIN core_postings p ON p.job = s.number AND p.run = ? AND p.outcome = 'selected'
       GROUP BY s.stage`,
    )
    .all(number) as { stage: string; n: number }[];
  const reached = new Map(passed.map((r) => [r.stage, Number(r.n)]));
  const stages = COLUMNS.map((stage) => {
    const here = jobs.filter((j) => j.state === stage).map((j) => ({ id: `job-${j.number}`, company: j.company, role: j.role, why: holds.get(`job-${j.number}`) ?? j.why }));
    return { stage, count: postings[stage] ?? here.length, reached: postings[stage] ?? reached.get(stage) ?? here.length, jobs: here };
  });
  const claimed = db.prepare("SELECT job, kind, holder FROM core_tasks WHERE run = ? AND state = 'held' ORDER BY number").all(number) as { job: number; kind: string; holder: string }[];
  const agents: z.infer<typeof boardShape>["agents"] = claimed.map((t) => {
    const work = stageOf(t.kind);
    return { stage: work.claimedAs ?? work.reaches, agent: name(t.holder), jobId: `job-${t.job}` as string | null };
  });
  if (run) agents.push(...readers(db, run.id).map((r) => ({ stage: "sourced" as const, agent: name(r.holder), jobId: null, site: r.site })));
  return boardShape.parse({
    run,
    sourcing: sourcing?.state ?? null,
    sources: sources.map((s) => ({ source: s.source, found: Number(s.found), selected: Number(s.selected) })),
    stages,
    agents,
  });
}
