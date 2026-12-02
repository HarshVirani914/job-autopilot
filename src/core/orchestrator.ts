// The orchestrator: the pipeline's own loop that moves the open run on, so that no step waits
// for an agent to ask for it. It watches the core's tables, since a run is started from any
// surface, including processes that end at once. Owns when work runs; the work is elsewhere.

import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { errorMessage } from "../util/error.ts";
import { transaction } from "./db.ts";
import { latestRun } from "./runs.ts";
import { sourceRun, type SourcingPlaces } from "./sourcing.ts";
import { sourcingState } from "./sourcing-store.ts";
import { anyOverdue, expireTasks } from "./tasks.ts";

/** Starts the loop; the function returned halts it and waits for the work in hand. Run it in one process only. */
export function orchestrate(db: DatabaseSync, places: SourcingPlaces, now: () => Date, everyMs: number): () => Promise<void> {
  const halt = new AbortController();
  const loop = async (): Promise<void> => {
    while (!halt.signal.aborted) {
      try {
        const at = now().toISOString();
        if (anyOverdue(db, at)) transaction(db, () => expireTasks({ db, who: "pipeline", reason: "", at }));
        const run = latestRun(db);
        if (run?.status === "running") {
          const state = sourcingState(db, run.id);
          if (state === null || state === "sourcing") await sourceRun(db, places, run.id, now, halt.signal);
        }
      } catch (error) {
        console.error(`orchestrator: ${errorMessage(error)}`);
      }
      await sleep(everyMs, undefined, { signal: halt.signal }).catch(() => undefined);
    }
  };
  const ended = loop();
  return () => {
    halt.abort();
    return ended;
  };
}
