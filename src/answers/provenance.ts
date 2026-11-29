// Answer provenance (spec, "Answer provenance" and user story 40d): every value the
// browser agent writes into a form is recorded with its source and a confidence. For
// the answer bank, the profile and the diversity rule the pipeline resolves the value
// again itself, so the record names the entry or profile field it really came from and
// an unknown question cannot be recorded as answered; for a story card, a generated
// document or an answer the agent wrote itself (a question the bank has no wording for)
// the agent names the reference and its confidence.

import { dataPaths } from "../config/data-dir.ts";
import { StateError, type FormValue, type RunStore } from "../pipeline/store.ts";
import {
  AnswersError,
  CONFIDENCE,
  DIVERSITY_RULE,
  isDiversityQuestion,
  loadAnswers,
  lookupAnswer,
  normalise,
  PREFER_NOT_TO_SAY,
  type AnswerMatch,
} from "./bank.ts";
import { loadApplicationDetails, personalField, type FormLang, type PersonalField, type RoleType } from "./personal.ts";

export const VALUE_SOURCES = ["answers", "profile", "rule", "story", "document", "written"] as const;
export type ValueSource = (typeof VALUE_SOURCES)[number];

export interface AnswersConfig {
  /** the user's approved screening answers. */
  answersPath: string;
  /** the user's profile, read for application_details. */
  profilePath: string;
}

export const defaultAnswersConfig: Omit<AnswersConfig, "profilePath"> = { answersPath: dataPaths({}).answersPath };

export interface WrittenValue {
  jobId: string;
  /** The form field's label or question as the form shows it. */
  field: string;
  value: string;
  required: boolean;
  source: ValueSource;
  profileField?: PersonalField | undefined;
  lang?: FormLang | undefined;
  roleType?: RoleType | undefined;
  ref?: string | undefined;
  confidence?: number | undefined;
}

/** Records a value written into the form of a job being applied to, with its provenance. */
export function recordFormValue(store: RunStore, config: AnswersConfig, w: WrittenValue): FormValue {
  store.lookup.runningIn("applying");
  const state = store.jobs.jobState(w.jobId);
  if (state === undefined) throw new StateError(`Job ${w.jobId} is not part of run ${store.latestRun()?.id ?? ""}.`);
  if (state !== "applying") throw new StateError(`Job ${w.jobId} is ${state}, not applying; values are recorded while its form is filled.`);

  const resolved = resolve(config, w);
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

interface Resolved {
  ref: string;
  match: AnswerMatch | null;
  confidence: number;
  resolved: string | null;
}

function resolve(config: AnswersConfig, w: WrittenValue): Resolved {
  switch (w.source) {
    case "rule": {
      if (w.required || !isDiversityQuestion(w.field)) {
        throw new AnswersError(`"${w.field}" is not an optional diversity or disability question; look it up in the answer bank.`);
      }
      const found = lookupAnswer(loadAnswers(config.answersPath), w.field, w.required);
      if (found.source === "answers") {
        throw new AnswersError(`"${w.field}" has the user's answer in answers.yml (${found.ref}); record it with source answers.`);
      }
      return { ref: DIVERSITY_RULE, match: null, confidence: CONFIDENCE.rule, resolved: PREFER_NOT_TO_SAY };
    }
    case "answers": {
      const found = lookupAnswer(loadAnswers(config.answersPath), w.field, w.required);
      if (found.status === "unknown") throw new AnswersError(`"${w.field}": ${found.reason}`);
      if (found.source !== "answers") {
        throw new AnswersError(`"${w.field}" has no answer in answers.yml; as an optional diversity question record it with source rule.`);
      }
      return { ref: found.ref, match: found.match, confidence: found.confidence, resolved: found.answer };
    }
    case "profile": {
      if (w.profileField === undefined) throw new AnswersError("A value from source profile needs profile_field.");
      const found = personalField(loadApplicationDetails(config.profilePath), {
        field: w.profileField,
        required: w.required,
        lang: w.lang,
        roleType: w.roleType,
      });
      if (found.status !== "answered" || found.value === null || found.confidence === null) {
        throw new AnswersError(`"${w.field}": ${found.reason ?? "not answered"}`);
      }
      return { ref: found.ref, match: null, confidence: found.confidence, resolved: found.value };
    }
    case "written": {
      const found = lookupAnswer(loadAnswers(config.answersPath), w.field, w.required);
      if (found.status === "answered") {
        throw new AnswersError(
          found.source === "answers"
            ? `"${w.field}" has the user's answer in answers.yml (${found.ref}); record it with source answers.`
            : `"${w.field}" is answered by rule; record it with source rule.`,
        );
      }
      if (w.ref === undefined || w.confidence === undefined) {
        throw new AnswersError("A value from source written needs ref (what it rests on) and confidence.");
      }
      return { ref: w.ref, match: null, confidence: w.confidence, resolved: null };
    }
    case "story":
    case "document":
      if (w.ref === undefined || w.confidence === undefined) {
        throw new AnswersError(`A value from source ${w.source} needs ref and confidence.`);
      }
      return { ref: w.ref, match: null, confidence: w.confidence, resolved: null };
  }
}
