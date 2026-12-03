// What the core has to tell the user: jobs that start to need them, a run that stops and a
// model that stops answering, read from the event log. Owns which changes are worth telling
// and how far the log has been told; wording, channels and silent mode are the host's.

import type { DatabaseSync } from "node:sqlite";

import { errorMessage } from "../util/error.ts";
import { boardOf } from "./board.ts";
import { transaction } from "./db.ts";
import { ledgerJob } from "./ledger.ts";
import { latestRun } from "./runs.ts";

export interface NoticeJob {
  jobId: string;
  company: string;
  title: string;
  url: string | null;
  reason: string;
}

export type CoreNotice =
  | ({ kind: "needs_you" } & NoticeJob)
  | { kind: "approval"; jobs: NoticeJob[] }
  | { kind: "run_stopped"; dryRun: boolean; reason: string | null; counts: { applied: number; needsYou: number; waiting: number } }
  | { kind: "run_paused"; reason: string };

export type Notify = (notice: CoreNotice) => void;

interface Row {
  id: number;
  subject_kind: string;
  subject_id: string;
  kind: string;
  reason: string;
  change: string;
}

type Waiting = { state: string; why: string; approval: string | null };

/** The job as it waits for the user now, or null when it no longer does. */
function waitingJob(db: DatabaseSync, id: string): (NoticeJob & { asked: boolean }) | null {
  const row = db.prepare("SELECT state, why, approval FROM core_jobs WHERE number = ?").get(Number(id.slice(4))) as Waiting | undefined;
  if (row?.state !== "needs_you") return null;
  const { company, role, url } = ledgerJob(db, id);
  return { jobId: id, company, title: role, url: url || null, reason: row.why, asked: row.approval === "asked" };
}

function runStopped(db: DatabaseSync, reason: string): CoreNotice | null {
  const run = latestRun(db);
  if (!run) return null;
  const waitingOn = boardOf(db).stages.find((s) => s.stage === "needs_you")?.jobs ?? [];
  const asked = waitingOn.filter((j) => waitingJob(db, j.id)?.asked).length;
  const applied = boardOf(db).stages.find((s) => s.stage === "applied")?.count ?? 0;
  return { kind: "run_stopped", dryRun: run.dryRun, reason: reason === "no reason given" ? null : reason, counts: { applied, needsYou: waitingOn.length - asked, waiting: asked } };
}

/** The notices of the events not told yet; marks them told, so that none is told twice. */
function untold(db: DatabaseSync): CoreNotice[] {
  const rows = db.prepare("SELECT e.* FROM core_events e, core_told t WHERE e.id > t.event ORDER BY e.id").all() as unknown as Row[];
  const last = rows.at(-1);
  if (!last) return [];
  const notices: CoreNotice[] = [];
  const approvals: NoticeJob[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const to = (JSON.parse(row.change) as { to: string }).to;
    if (row.subject_kind === "job" && to === "needs_you" && !seen.has(row.subject_id)) {
      seen.add(row.subject_id);
      const job = waitingJob(db, row.subject_id);
      if (!job) continue;
      const { asked, ...said } = job;
      if (asked) approvals.push(said);
      else notices.push({ kind: "needs_you", ...said });
    }
    if (row.kind === "run_paused") notices.push({ kind: "run_paused", reason: row.reason });
    if (row.kind === "run_stopped") {
      const stopped = runStopped(db, row.reason);
      if (stopped) notices.push(stopped);
    }
  }
  db.prepare("UPDATE core_told SET event = ?").run(last.id);
  if (approvals.length > 0) notices.push({ kind: "approval", jobs: approvals });
  return notices;
}

/** Tells what happened since the last call; a notice the host fails to tell is logged and not repeated. */
export function tellNews(db: DatabaseSync, notify: Notify): void {
  for (const notice of transaction(db, () => untold(db))) {
    try {
      notify(notice);
    } catch (error) {
      console.error(`notice not told: ${errorMessage(error)}`);
    }
  }
}
