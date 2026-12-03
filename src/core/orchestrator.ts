// The orchestrator: the pipeline's own loop that moves the open run on, so that no step waits
// for an agent to ask for it. It watches the core's tables, since a run is started from any
// surface, including processes that end at once. Owns when work runs; the work is elsewhere.

import type { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";

import { errorMessage } from "../util/error.ts";
import { transaction } from "./db.ts";
import { watchModel, type ModelWatch } from "./model-watch.ts";
import { tellNews, type Notify } from "./notices.ts";
import { releaseJobs } from "./release.ts";
import { sweepWhenDue } from "./retention.ts";
import { latestRun } from "./runs.ts";
import { sourceRun, type SourcingPlaces } from "./sourcing.ts";
import { sourcingState } from "./sourcing-store.ts";
import { summariseWhenEnded } from "./summary.ts";
import { readMailWhenDue, type Mailbox } from "./replies.ts";
import { anyOverdue, expireTasks } from "./tasks.ts";

/** Starts the loops; the function returned halts them and waits for the work in hand. Run it in one process only. */
export function orchestrate(db: DatabaseSync, places: SourcingPlaces, now: () => Date, everyMs: number, model?: ModelWatch, mail?: Mailbox, notify?: Notify): () => Promise<void> {
  const halt = new AbortController();
  const loop = async (work: () => Promise<void>): Promise<void> => {
    while (!halt.signal.aborted) {
      try {
        await work();
      } catch (error) {
        console.error(`orchestrator: ${errorMessage(error)}`);
      }
      await sleep(everyMs, undefined, { signal: halt.signal }).catch(() => undefined);
    }
  };
  const source = async (): Promise<void> => {
    const at = now().toISOString();
    if (anyOverdue(db, at)) transaction(db, () => expireTasks({ db, who: "pipeline", reason: "", at }));
    const run = latestRun(db);
    if (run?.status !== "running") return;
    const state = sourcingState(db, run.id);
    if (state === null || state === "sourcing") await sourceRun(db, places, run.id, now, halt.signal);
  };
  // Sourcing runs for as long as its budget, and a job tailored meanwhile does not wait for it.
  const ended = Promise.all([loop(source), loop(() => releaseJobs(db, places, now, halt.signal)), loop(summariseWhenEnded(db, places, now)), loop(sweepWhenDue(db, places, now)), ...(model ? [loop(watchModel(db, model, now))] : []), ...(mail ? [loop(() => readMailWhenDue(db, places, mail, now))] : []), ...(notify ? [loop(async () => tellNews(db, notify))] : [])]);
  return async () => {
    halt.abort();
    await ended;
  };
}
