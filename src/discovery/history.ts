// The pipeline's own memory of earlier runs: a role an earlier real run submitted, handed to
// the user or clicked Submit on is not tailored or applied to again. The tracker alone misses it
// when the board names the company differently from the tracker row.

import { normaliseCompany, sameRole } from "./dedupe.ts";
import { sameCompany } from "../tracker/match.ts";
import type { RunStore } from "../pipeline/store.ts";

export interface EarlierAttempt {
  runId: string;
  state: string;
}

/** The title similarity used when the caller has no search settings (selection). */
const DEFAULT_SIMILARITY = 0.75;

/** The earlier run's attempt at the same company and role as `posting`, or undefined. */
export function earlierAttempt(
  store: RunStore,
  runId: string,
  posting: { company: string; title: string },
  similarity: number = DEFAULT_SIMILARITY,
): EarlierAttempt | undefined {
  const company = normaliseCompany(posting.company);
  return store.jobs
    .earlierAttempts(runId)
    .find((a) => sameCompany(normaliseCompany(a.company), company) && sameRole(a.title, posting.title, similarity));
}

/** The skip reason for a role an earlier run already took on. */
export function earlierAttemptReason(a: EarlierAttempt): string {
  return `earlier run: this role was already ${a.state === "submitted" ? "submitted" : a.state === "needs-you" ? "handed to you (needs-you)" : "worked on"} in ${a.runId}`;
}
