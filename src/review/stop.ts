// `autopilot stop`: stops the open run from the command line, the same way the review UI's Stop
// button does (scripts/otium.sh stop runs it). Every run tool then refuses until resume_run, and the
// browser proxy refuses the agent's browser calls. Exits 1 when no run is open.
// Settings: see docs/reference.md.

import { clockFromEnv } from "../discovery/adapters.ts";
import { StateError, RunStore } from "../pipeline/store.ts";
import { stop } from "./handoff.ts";
import { defaultSummaryDir, summariseRunEnds } from "./summary.ts";

const now = clockFromEnv(process.env);
const store = new RunStore(process.env["AUTOPILOT_STATE_DB"] ?? "runs/state.db", now);
// The stopped run's summary is written, as for any run end.
summariseRunEnds(store, process.env["AUTOPILOT_SUMMARY_DIR"] ?? defaultSummaryDir, now);
try {
  const run = stop(store);
  process.stdout.write(`Run ${run.id} stopped in phase ${run.phase}. resume_run continues it.\n`);
} catch (error) {
  if (!(error instanceof StateError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
} finally {
  store.close();
}
