// The causes a job waits for: something outside the job that must be fixed. Each is a
// preflight check, so that what a run needs to start and what a parked job waits for cannot
// disagree. Owns naming a cause and telling when it is fixed.

import { dataPaths } from "../config/data-dir.ts";
import { Settings } from "../settings/store.ts";
import { curatedDocuments } from "./preflight/curated-documents.ts";
import { documentsConfig } from "./preflight/documents-config.ts";
import type { Check, CheckContext } from "./preflight/check.ts";
import { environmentOf, type PreflightPlaces } from "./preflight/preflight.ts";
import { profile } from "./preflight/profile.ts";

const CAUSES: readonly Check[] = [documentsConfig, curatedDocuments, profile];

const WAITING = "waiting for: ";

/** The cause of a failure while the run is paused for the model; the run, not a check, says when it is fixed. */
export const MODEL_WAIT = `${WAITING}model`;

/** What the causes are checked against: the user's files and the environment as a run sees them now. */
export function checkContext(places: PreflightPlaces, now: Date): CheckContext {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    return { paths: dataPaths({ ...env, AUTOPILOT_DATA: places.dataDir, AUTOPILOT_RESUMES: "" }), env, sessionsPath: places.sessionsPath, now };
  } finally {
    settings.close();
  }
}

const fails = (check: Check, context: CheckContext): boolean => {
  try {
    check.run(context);
    return false;
  } catch {
    return true;
  }
};

/** Why a job is parked after a failure: the first cause that does not hold, else the failure itself. */
export function causeOf(context: CheckContext, failure: string): string {
  const cause = CAUSES.find((check) => fails(check, context));
  return cause ? `${WAITING}${cause.name}` : failure;
}

/** Whether what a job waits for is there now; false for a job that waits for no named cause. */
export function fixed(context: CheckContext, why: string): boolean {
  const check = CAUSES.find((c) => why === `${WAITING}${c.name}`);
  return check !== undefined && !fails(check, context);
}
