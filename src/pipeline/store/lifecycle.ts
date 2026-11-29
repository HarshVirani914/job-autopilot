// A run's life: start, stop, resume, phase changes, further rounds, the run-end listeners and the run
// history. RunStore delegates here.

import { randomUUID } from "node:crypto";
import { errorMessage } from "../../util/error.ts";
import { nextPhase, type Phase } from "../states.ts";
import { type Run, StateError } from "./types.ts";
import { type RunRow, toRun } from "./rows.ts";
import type { StoreCore } from "./core.ts";
import type { RunLookup } from "./run-lookup.ts";
import type { Takeover } from "./takeover.ts";

/** Run start, stop, resume, phase changes and the run history. */
export class RunLifecycle {
  readonly core: StoreCore;
  readonly lookup: RunLookup;
  readonly takeover: Takeover;
  readonly #runEnd: ((run: Run) => void)[] = [];

  constructor(core: StoreCore, lookup: RunLookup, takeover: Takeover) {
    this.core = core;
    this.lookup = lookup;
    this.takeover = takeover;
  }

  /**
   * Starts a run in phase warm-up, or, with `applyOnly`, a live run in phase applying
   * that applies only the jobs the user approved or handed back (releaseApproved brings them in).
   */
  startRun(dryRun: boolean, applyOnly = false): Run {
    if (applyOnly && dryRun)
      throw new StateError(
        "An apply-only run is always live: it applies what the user approved or handed back.",
      );
    const open = this.lookup.latest();
    if (open && open.status !== "finished") {
      throw new StateError(
        `Run ${open.id} is ${open.status} in phase ${open.phase}; resume or finish it before starting a new run.`,
      );
    }
    const ts = this.core.timestamp();
    const id = `run-${randomUUID()}`;
    const phase = applyOnly ? "applying" : "warm-up";
    this.core.transaction(() => {
      this.core.db
        .prepare(
          "INSERT INTO runs (id, dry_run, apply_only, phase, status, started_at, updated_at) VALUES (?, ?, ?, ?, 'running', ?, ?)",
        )
        .run(id, dryRun ? 1 : 0, applyOnly ? 1 : 0, phase, ts, ts);
      this.notePhase(id, phase, ts);
      this.takeover.carryNeedsYou(id, dryRun, ts);
    });
    return this.lookup.mustGet(id);
  }

  stopRun(reason: string | null): Run {
    const run = this.lookup.open();
    if (run.status === "stopped") return run;
    this.core.db
      .prepare(
        "UPDATE runs SET status = 'stopped', stop_reason = ?, updated_at = ? WHERE id = ?",
      )
      .run(reason, this.core.timestamp(), run.id);
    return this.ended(this.lookup.mustGet(run.id));
  }

  /** Continues the open run from its saved phase. A running run is returned unchanged. */
  resumeRun(): Run {
    const run = this.lookup.open();
    if (run.status === "running") return run;
    this.core.db
      .prepare(
        "UPDATE runs SET status = 'running', stop_reason = NULL, updated_at = ? WHERE id = ?",
      )
      .run(this.core.timestamp(), run.id);
    return this.lookup.mustGet(run.id);
  }

  /**
   * Marks `phase` done and moves to the next one; after reporting the run is finished.
   * The caller names the phase it finished, so a retried call cannot skip a phase.
   */
  completePhase(phase: Phase): Run {
    const run = this.lookup.open();
    if (run.status !== "running") {
      throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    }
    if (run.phase !== phase) {
      throw new StateError(
        `Run ${run.id} is in phase ${run.phase}, not ${phase}.`,
      );
    }
    const next = nextPhase(phase);
    const ts = this.core.timestamp();
    if (next) {
      this.core.db
        .prepare("UPDATE runs SET phase = ?, updated_at = ? WHERE id = ?")
        .run(next, ts, run.id);
    } else {
      this.core.db
        .prepare(
          "UPDATE runs SET status = 'finished', updated_at = ? WHERE id = ?",
        )
        .run(ts, run.id);
      return this.ended(this.lookup.mustGet(run.id));
    }
    this.notePhase(run.id, next ?? "finished", ts);
    return this.lookup.mustGet(run.id);
  }

  /**
   * Starts another discovery round of the running run: from phase applying back to
   * discovery, with a fresh batch and every source to read again. The jobs of earlier
   * rounds keep their states and are never selected again.
   */
  startRound(): Run {
    const run = this.lookup.runningIn("applying");
    if (run.phase !== "applying")
      throw new StateError(
        `Run ${run.id} is in phase ${run.phase}; a new round starts from phase applying.`,
      );
    const ts = this.core.timestamp();
    this.core.transaction(() => {
      const top = (
        this.core.db
          .prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM job_moves")
          .get() as { n: number }
      ).n;
      this.core.db
        .prepare(
          "UPDATE runs SET phase = 'discovery', round = round + 1, round_seq = ?, updated_at = ? WHERE id = ?",
        )
        .run(top, ts, run.id);
      this.core.db
        .prepare("DELETE FROM discovery_reads WHERE run_id = ?")
        .run(run.id);
      this.notePhase(run.id, "discovery", ts);
    });
    return this.lookup.mustGet(run.id);
  }

  /**
   * Calls `listener` whenever a run ends in this process: stopped (stop_run, the review
   * UI, `autopilot stop`, the run window, a model outage) or finished. A failing listener
   * is logged and never keeps a run from stopping.
   */
  onRunEnd(listener: (run: Run) => void): void {
    this.#runEnd.push(listener);
  }

  /** Every run, newest first. */
  runs(): Run[] {
    return (
      this.core.db
        .prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC")
        .all() as unknown as RunRow[]
    ).map(toRun);
  }

  run(id: string): Run | undefined {
    const row = this.core.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      | RunRow
      | undefined;
    return row && toRun(row);
  }

  /** When a run entered each phase, and "finished" when reporting was completed. */
  runPhases(runId: string): { phase: Phase | "finished"; at: string }[] {
    return (
      this.core.db
        .prepare(
          "SELECT phase, at FROM run_phases WHERE run_id = ? ORDER BY seq",
        )
        .all(runId) as unknown as {
        phase: Phase | "finished";
        at: string;
      }[]
    ).map((r) => ({ phase: r.phase, at: r.at }));
  }

  ended(run: Run): Run {
    for (const listener of this.#runEnd) {
      try {
        listener(run);
      } catch (error) {
        process.stderr.write(
          `run end: ${errorMessage(error)}\n`,
        );
      }
    }
    return run;
  }

  notePhase(runId: string, phase: Phase | "finished", at: string): void {
    this.core.db
      .prepare("INSERT INTO run_phases (run_id, phase, at) VALUES (?, ?, ?)")
      .run(runId, phase, at);
  }
}