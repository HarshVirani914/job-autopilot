// Reads what the night and the morning left in the core's state, in the shape the acceptance
// criteria judge. Every run counts: a job handed back in the morning is worked on in a later
// run. Reads only; judges nothing (check*.ts do).

import { existsSync } from "node:fs";
import { join } from "node:path";

import { attemptOf } from "../core/attempts.ts";
import { openCoreDatabase } from "../core/db.ts";
import { ledgerJobs } from "../core/ledger.ts";
import { routeOf } from "../core/routes.ts";
import { latestRun } from "../core/runs.ts";
import { postingEntries, sourcingOf } from "../core/sourcing-store.ts";
import { jobRecord, type JobRecord } from "../core/stages.ts";
import type { NightRecord, PipelineJob, PipelineRecord } from "./check.ts";

type Progress = NonNullable<JobRecord["progress"]>;

/** The kind of flag the criteria name, read from what the job waits for. */
function flagOf(why: string): string {
  if (/captcha/i.test(why)) return "captcha";
  if (/step cap/i.test(why)) return "step-cap";
  if (/question/i.test(why)) return "unknown-question";
  if (/log ?in|sign ?in/i.test(why)) return "login";
  return "error";
}

/** A core state in the words of the criteria: released is a job waiting for a later window. */
function stateOf({ state, approval }: Progress): string {
  if (state === "applied") return "submitted";
  if (state === "needs_you") return approval === "asked" ? "queued" : "needs-you";
  if (state === "skipped" || state === "closed") return "skipped";
  if (state === "retrying") return "failed";
  if (state === "staged" || state === "checked_open") return "released";
  return state;
}

function reasonOf({ state, cause, why }: Progress): string | null {
  if (cause === "no_way_to_apply") return `no application found: ${why}`;
  if (state === "closed") return `closed: ${why}`;
  return why;
}

/** The latest run, every job that entered the stages and what the night recorded; no run before the first. */
export function readPipeline(dataDir: string): PipelineRecord {
  if (!existsSync(join(dataDir, "otium.db"))) return { run: null, jobs: [] };
  const db = openCoreDatabase(dataDir);
  try {
    const latest = latestRun(db);
    if (!latest) return { run: null, jobs: [] };
    const runs = Array.from({ length: Number(latest.id.slice(4)) }, (_, i) => `run-${i + 1}`);
    const urls = new Map<string, Set<string>>();
    for (const run of runs) for (const p of postingEntries(db, run)) if (p.jobId) urls.set(p.jobId, (urls.get(p.jobId) ?? new Set()).add(p.url));

    const jobs: PipelineJob[] = [];
    const night: NightRecord = {
      discovery: runs.flatMap((run) => {
        const s = sourcingOf(db, run);
        if (!s) return [];
        // A portal behind a wall is left alone, as it must be: it is not a source that failed.
        const walled = new Set(db.prepare("SELECT site FROM core_portal_reads WHERE run = ? AND state = 'blocked'").all(Number(run.slice(4))).map((r) => r["site"]));
        const failed = s.errors.filter((e) => !walled.has(e.board)).length;
        const sources = s.sources - walled.size;
        const unread = Math.max(0, s.sources - s.read) + failed;
        return [{ sources, read: sources - unread, unread, outcome: s.state === "done" || s.state === "batch_full" ? "done" : s.state }];
      }),
      drafts: [],
      formValues: [],
    };
    for (const entry of ledgerJobs(db)) {
      const { progress, stages } = jobRecord(db, entry.id);
      if (!progress) continue;
      const attempt = attemptOf(db, entry.id);
      const reached = attempt.task !== "" || attempt.submitClickedAt !== null;
      // Nothing is applying a job of a finished run: it waits, unless Submit was clicked and nothing proves it.
      const waits = progress.state === "applying" && latest.status === "closed" && attempt.submitClickedAt === null;
      jobs.push({
        jobId: entry.id,
        state: waits ? "released" : stateOf(progress),
        reason: reasonOf(progress),
        title: entry.role,
        applyUrl: reached ? (routeOf(db, entry.id)?.url ?? entry.url) : null,
        sourceUrls: [...(urls.get(entry.id) ?? [])],
        flagKind: progress.state === "needs_you" && progress.approval !== "asked" ? flagOf(progress.why ?? "") : null,
        openCheck: progress.state === "closed" ? "closed" : null,
      });
      const row = db.prepare("SELECT fit, commands, proposals FROM core_applications WHERE job = ? ORDER BY run DESC LIMIT 1").get(Number(entry.id.slice(4))) as { fit: string | null; commands: string; proposals: string } | undefined;
      if (row && stages.some((s) => s.stage === "tailored")) {
        const commands = JSON.parse(row.commands) as { command: string; exitCode: number }[];
        const proposals = JSON.parse(row.proposals) as { critical?: boolean }[];
        night.drafts.push({
          jobId: entry.id,
          verdict: row.fit ? ((JSON.parse(row.fit) as { verdict?: string }).verdict ?? null) : null,
          commands: Object.fromEntries(commands.map((c) => [c.command, c.exitCode])),
          criticalProposals: proposals.filter((p) => p.critical).length,
        });
      }
      night.formValues.push(...attempt.answers.map((a) => ({ jobId: entry.id, field: a.field, source: a.source, ref: a.ref })));
    }
    const run = { id: latest.id, dryRun: latest.dryRun, status: latest.status === "closed" ? "finished" : latest.status, phase: latest.status === "running" ? "applying" : latest.status };
    // The core does not meter the model, so a run reports no tokens.
    return { run, jobs, night, usage: null };
  } finally {
    db.close();
  }
}
