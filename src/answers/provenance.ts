// Answer provenance: every value the browser agent writes into a form is recorded with its
// source and confidence. Bank, profile and diversity-rule values are resolved again here,
// so the record names the real entry and an unknown question cannot be recorded as answered.
// Story, document and written values carry the agent's own reference and confidence.

import { dataPaths } from "../config/data-dir.ts";
import { StateError, type FormValue, type RunStore } from "../pipeline/store.ts";
import { normalise } from "./bank.ts";
import { resolveValue, type AnswersConfig, type WrittenValue as Value } from "./resolve.ts";

export { VALUE_SOURCES, type AnswersConfig, type ValueSource } from "./resolve.ts";

/** Default config; the profile path is filled in by the server. */
export const defaultAnswersConfig: Omit<AnswersConfig, "profilePath"> = { answersPath: dataPaths({}).answersPath };

/** What the agent reports about one value it wrote into a form of a job. */
export interface WrittenValue extends Value {
  jobId: string;
}

/** Records a value written into the form of a job being applied to, with its provenance. Throws StateError unless the job is applying, AnswersError when the source does not back the value. */
export function recordFormValue(store: RunStore, config: AnswersConfig, w: WrittenValue): FormValue {
  store.lookup.runningIn("applying");
  const state = store.jobs.jobState(w.jobId);
  if (state === undefined) throw new StateError(`Job ${w.jobId} is not part of run ${store.latestRun()?.id ?? ""}.`);
  if (state !== "applying") throw new StateError(`Job ${w.jobId} is ${state}, not applying; values are recorded while its form is filled.`);

  const resolved = resolveValue(config, w);
  return store.drafts.addFormValue({
    jobId: w.jobId,
    field: w.field,
    value: w.value,
    required: w.required,
    source: w.source,
    ...resolved,
    matchesResolved: resolved.resolved === null ? null : normalise(resolved.resolved) === normalise(w.value),
  });
}
