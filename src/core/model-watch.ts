// The one thing that pauses a run: an unreachable model. The run is paused while the model is
// away and goes on when it answers again. Owns acting on the model's state; finding it out is
// the service's model controller, which is passed in.

import type { DatabaseSync } from "node:sqlite";

import { transaction } from "./db.ts";
import { latestRun, pauseRun, unpauseRun, type Change } from "./runs.ts";
import { renewTasks } from "./tasks.ts";

/** What the core needs of the model: whether it answers, and a way to ask it now. */
export interface ModelWatch {
  state(): "unknown" | "up" | "down";
  /** Why it is down, or null. */
  error(): string | null;
  /** Asks the model once; what it answers shows in `state`. */
  check(): Promise<void>;
}

/** The work of one watching step; the one returned asks the model afresh whenever a run starts or is resumed. */
export function watchModel(db: DatabaseSync, model: ModelWatch, now: () => Date): () => Promise<void> {
  let asked: string | null = null;
  return async () => {
    const run = latestRun(db);
    if (run?.status !== "running") {
      asked = null;
      return;
    }
    const since = `${run.id} ${run.updatedAt}`;
    if (asked !== since) {
      asked = since;
      model.check().catch((error: unknown) => console.error(`the model could not be asked: ${String(error)}`));
    }
    const state = model.state();
    const change = (reason: string): Change => ({ db, who: "pipeline", reason, at: now().toISOString() });
    if (state === "down" && !run.paused) transaction(db, () => pauseRun(change(`the model is unreachable: ${model.error() ?? "no answer"}`)));
    if (state === "up" && run.paused) {
      transaction(db, () => {
        const c = change("the model answers again");
        // Nobody's lease runs out for a wait the run imposed.
        if (unpauseRun(c)) renewTasks(c, run.id);
      });
    }
  };
}
