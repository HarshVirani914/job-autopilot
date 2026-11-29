// Finding runs: the newest, the open one, or one by id. Every aggregate that works on "the open run"
// takes a RunLookup, so none re-implements it.

import type { StoreCore } from "./core.ts";
import { type RunRow, toRun } from "./rows.ts";
import { phasesAllowing, type Phase } from "../states.ts";
import { type Run, StateError } from "./types.ts";

/** Finds the newest, open or named run for the other store modules. */
export class RunLookup {
  readonly core: StoreCore;

  constructor(core: StoreCore) {
    this.core = core;
  }

  /** The newest run, finished or not. */
  latest(): Run | undefined {
    const row = this.core.db
      .prepare("SELECT * FROM runs ORDER BY started_at DESC, rowid DESC LIMIT 1")
      .get() as RunRow | undefined;
    return row && toRun(row);
  }

  mustLatest(): Run {
    const run = this.latest();
    if (!run) throw new StateError("There is no run yet.");
    return run;
  }

  /** The run being worked on; throws when the last one is finished. */
  open(): Run {
    const run = this.latest();
    if (!run || run.status === "finished") throw new StateError("No run is open; start one first.");
    return run;
  }

  mustGet(id: string): Run {
    const row = this.core.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as RunRow | undefined;
    if (!row) throw new Error(`Run ${id} vanished from the store.`);
    return toRun(row);
  }

  /**
   * The open run, if it is running and in one of `phases`. Tools that do the work of one
   * phase call this first, so they cannot run out of order or while stopped.
   */
  runningIn(...phases: Phase[]): Run {
    const run = this.open();
    if (run.status !== "running")
      throw new StateError(`Run ${run.id} is ${run.status}; resume it first.`);
    const allowed = phasesAllowing(phases);
    if (!allowed.includes(run.phase)) {
      const early =
        allowed.length > phases.length
          ? ", or earlier from phase discovery on while those phases are still open"
          : "";
      throw new StateError(
        `Run ${run.id} is in phase ${run.phase}; this tool works in phase ${phases.join(" or ")}${early}.`,
      );
    }
    return run;
  }
}