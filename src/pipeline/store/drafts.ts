// Drafts: the tailored CV and cover letter of a job in a run, with the CV commands that built them,
// the proposals they raised and the form values written into applications. RunStore delegates here.

import type { StoreCore } from "./core.ts";
import { type CvRunRow, type DraftRow, type FormValueRow, type ProposalRow } from "./rows.ts";
import type { RunLookup } from "./run-lookup.ts";
import type { CvRun, Draft, FormValue, Proposal } from "./types.ts";

/** Drafts and what was recorded while building them. */
export class DraftStore {
  readonly core: StoreCore;
  readonly lookup: RunLookup;

  constructor(core: StoreCore, lookup: RunLookup) {
    this.core = core;
    this.lookup = lookup;
  }

  /** The draft of a job in the latest run, or undefined when the job was never handed out. */
  draft(jobId: string): Draft | undefined {
    const run = this.lookup.latest();
    return run && this.get(run.id, jobId);
  }

  /** Records the front matter written to the job's job_posting.md and the intake answers in it. */
  setDraftPosting(jobId: string, frontMatter: object, intake: object): Draft {
    const run = this.lookup.open();
    this.core.db
      .prepare(
        "UPDATE drafts SET front_matter = ?, intake = ? WHERE run_id = ? AND job_id = ?",
      )
      .run(JSON.stringify(frontMatter), JSON.stringify(intake), run.id, jobId);
    return this.mustGet(run.id, jobId);
  }

  /** Records the fit rows and verdict the agent wrote into fit.md. */
  setDraftFit(jobId: string, fit: object): Draft {
    const run = this.lookup.open();
    this.core.db
      .prepare("UPDATE drafts SET fit = ? WHERE run_id = ? AND job_id = ?")
      .run(JSON.stringify(fit), run.id, jobId);
    return this.mustGet(run.id, jobId);
  }

  /** Records one run of a CV command for a job of the open run. */
  addCvRun(
    jobId: string,
    command: string,
    exitCode: number,
    result: object,
  ): CvRun {
    const run = this.lookup.open();
    const res = this.core.db
      .prepare(
        "INSERT INTO cv_runs (run_id, job_id, command, exit_code, result, at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.id,
        jobId,
        command,
        exitCode,
        JSON.stringify(result),
        this.core.timestamp(),
      );
    return this.#cvRun(Number(res.lastInsertRowid));
  }

  /** Records a provisional item proposed for a job of the open run, with its class. */
  addProposal(
    jobId: string,
    p: { id: string; kind: string; critical: boolean; reasons: string[] },
  ): Proposal {
    const run = this.lookup.open();
    const at = this.core.timestamp();
    this.core.db
      .prepare(
        "INSERT INTO proposals (run_id, job_id, item_id, kind, critical, reasons, at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        run.id,
        jobId,
        p.id,
        p.kind,
        p.critical ? 1 : 0,
        JSON.stringify(p.reasons),
        at,
      );
    return { ...p, at };
  }

  /** Records a value written into the form of a job of the open run, with its provenance. */
  addFormValue(v: Omit<FormValue, "at">): FormValue {
    const run = this.lookup.open();
    const at = this.core.timestamp();
    this.core.db
      .prepare(
        `INSERT INTO form_values (run_id, job_id, field, value, required, source, ref, match, confidence, resolved, matches_resolved, at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        v.jobId,
        v.field,
        v.value,
        v.required ? 1 : 0,
        v.source,
        v.ref,
        v.match,
        v.confidence,
        v.resolved,
        v.matchesResolved === null ? null : v.matchesResolved ? 1 : 0,
        at,
      );
    return { ...v, at };
  }

  /** The values written into a job's form in the latest run, in the order they were recorded. */
  formValues(jobId: string): FormValue[] {
    const run = this.lookup.latest();
    if (!run) return [];
    const rows = this.core.db
      .prepare(
        "SELECT * FROM form_values WHERE run_id = ? AND job_id = ? ORDER BY seq",
      )
      .all(run.id, jobId) as unknown as FormValueRow[];
    return rows.map((r) => ({
      jobId: r.job_id,
      field: r.field,
      value: r.value,
      required: r.required === 1,
      source: r.source,
      ref: r.ref,
      match: r.match,
      confidence: r.confidence,
      resolved: r.resolved,
      matchesResolved:
        r.matches_resolved === null ? null : r.matches_resolved === 1,
      at: r.at,
    }));
  }

  /** The drafts of one run, in the order they were handed out for tailoring. */
  inRun(runId: string): Draft[] {
    const rows = this.core.db
      .prepare(
        "SELECT job_id FROM drafts WHERE run_id = ? ORDER BY claimed_at, job_id",
      )
      .all(runId) as unknown as { job_id: string }[];
    return rows
      .map((r) => this.get(runId, r.job_id))
      .filter((d): d is Draft => d !== undefined);
  }

  /** Form values of one run whose value differs from what its source says (matchesResolved false). */
  mismatchedFormValues(runId: string): FormValue[] {
    const rows = this.core.db
      .prepare(
        "SELECT * FROM form_values WHERE run_id = ? AND matches_resolved = 0 ORDER BY seq",
      )
      .all(runId) as unknown as FormValueRow[];
    return rows.map((r) => ({
      jobId: r.job_id,
      field: r.field,
      value: r.value,
      required: r.required === 1,
      source: r.source,
      ref: r.ref,
      match: r.match,
      confidence: r.confidence,
      resolved: r.resolved,
      matchesResolved: false,
      at: r.at,
    }));
  }

  /** A job's draft in one run. */
  draftIn(runId: string, jobId: string): Draft | undefined {
    return this.get(runId, jobId);
  }

  /** The latest record of a provisional item proposed for a job, in any run. */
  proposal(
    itemId: string,
  ): (Proposal & { runId: string; jobId: string }) | undefined {
    const row = this.core.db
      .prepare(
        "SELECT * FROM proposals WHERE item_id = ? ORDER BY at DESC, rowid DESC LIMIT 1",
      )
      .get(itemId) as
      | (ProposalRow & { run_id: string; job_id: string })
      | undefined;
    if (!row) return undefined;
    return {
      id: row.item_id,
      kind: row.kind,
      critical: row.critical === 1,
      reasons: JSON.parse(row.reasons) as string[],
      at: row.at,
      runId: row.run_id,
      jobId: row.job_id,
    };
  }

  get(runId: string, jobId: string): Draft | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM drafts WHERE run_id = ? AND job_id = ?")
      .get(runId, jobId) as DraftRow | undefined;
    if (!row) return undefined;
    const seqs = this.core.db
      .prepare(
        "SELECT max(seq) AS seq FROM cv_runs WHERE run_id = ? AND job_id = ? GROUP BY command ORDER BY seq",
      )
      .all(runId, jobId) as unknown as { seq: number }[];
    const proposals = this.core.db
      .prepare(
        "SELECT * FROM proposals WHERE run_id = ? AND job_id = ? ORDER BY at, rowid",
      )
      .all(runId, jobId) as unknown as ProposalRow[];
    const json = (v: string | null): Record<string, unknown> | null =>
      v === null ? null : (JSON.parse(v) as Record<string, unknown>);
    return {
      jobId: row.job_id,
      agent: row.agent,
      app: row.app,
      claimedAt: row.claimed_at,
      frontMatter: json(row.front_matter),
      intake: json(row.intake),
      fit: json(row.fit),
      commands: seqs.map((s) => this.#cvRun(Number(s.seq))),
      proposals: proposals.map((p) => ({
        id: p.item_id,
        kind: p.kind,
        critical: p.critical === 1,
        reasons: JSON.parse(p.reasons) as string[],
        at: p.at,
      })),
    };
  }

  mustGet(runId: string, jobId: string): Draft {
    const draft = this.get(runId, jobId);
    if (!draft)
      throw new Error(`Draft of job ${jobId} vanished from the store.`);
    return draft;
  }

  #cvRun(seq: number): CvRun {
    const row = this.core.db
      .prepare("SELECT * FROM cv_runs WHERE seq = ?")
      .get(seq) as CvRunRow | undefined;
    if (!row) throw new Error(`cv run ${seq} vanished from the store.`);
    return {
      seq: Number(row.seq),
      command: row.command,
      exitCode: Number(row.exit_code),
      at: row.at,
      result: JSON.parse(row.result) as Record<string, unknown>,
    };
  }
}