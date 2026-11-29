// The answer tools of the pipeline server: look up a screening question, resolve a personal
// field, record each value written into a form with its provenance, and read the records back.

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { JD_ENUMS } from "../tailoring/application.ts";
import { AnswersError, loadAnswers, lookupAnswer } from "./bank.ts";
import { FORM_LANGS, loadApplicationDetails, PERSONAL_FIELDS, personalField } from "./personal.ts";
import { recordFormValue, VALUE_SOURCES, type AnswersConfig } from "./provenance.ts";

const lookupOutput = {
  status: z.enum(["answered", "unknown"]),
  answer: z.string().nullable(),
  source: z.enum(["answers", "rule"]).nullable(),
  ref: z.string().nullable(),
  match: z.enum(["exact", "normalised"]).nullable(),
  confidence: z.number().nullable(),
  reason: z.string().nullable(),
};

const personalOutput = {
  status: z.enum(["answered", "unknown", "withheld"]),
  value: z.string().nullable(),
  source: z.literal("profile"),
  ref: z.string(),
  confidence: z.number().nullable(),
  reason: z.string().nullable(),
};

const formValueShape = z.object({
  jobId: z.string(),
  field: z.string(),
  value: z.string(),
  required: z.boolean(),
  source: z.enum(VALUE_SOURCES),
  ref: z.string(),
  match: z.enum(["exact", "normalised"]).nullable(),
  confidence: z.number(),
  resolved: z.string().nullable(),
  matchesResolved: z.boolean().nullable(),
  at: z.string(),
});

const required = z.boolean().describe("Whether the form marks the field as required.");
const lang = z.enum(FORM_LANGS).optional().describe("The form's language; salutation needs it.");
const roleType = z.enum(JD_ENUMS.roleType).optional().describe("The job's role_type from its front matter; salary_expectation needs it.");

/** Registers lookup_answer, get_personal_field, record_form_value and get_form_values. */
export function registerAnswerTools(server: McpServer, store: RunStore, config: AnswersConfig): void {
  server.registerTool(
    "lookup_answer",
    {
      title: "Look up a screening answer",
      description:
        "Answer a screening question from the user's approved answers.yml: a question equal to one of an entry's variants (exact, confidence 1), or equal once case, accents, punctuation, spacing and required/optional markers are ignored (normalised, confidence 0.9), returns the entry's answer and id. The user's bank answers are used for every question they cover, demographic ones included, required or not. Spaces and hyphens inside words are ignored too (\"Deutsch-Kenntnisse\" is \"Deutschkenntnisse\"). Anything else is unknown to the bank: write its answer yourself from the user's facts and record it with source written (see resolve_questions); except that an optional (not required) diversity or disability question the bank does not cover (gender, ethnicity, disability, veteran status, sexual orientation, Geschlecht, Schwerbehinderung) is answered \"Prefer not to say\" by rule: pick the form's equivalent option, such as \"Decline to self-identify\" or \"Keine Angabe\". answers.yml is read on every call. Works with or without a run.",
      inputSchema: { question: z.string().min(1).describe("The question exactly as the form shows it."), required },
      outputSchema: lookupOutput,
      annotations: { readOnlyHint: true },
    },
    ({ question, required }) => guarded(() => result({ ...lookupAnswer(loadAnswers(config.answersPath), question, required) })),
  );

  server.registerTool(
    "get_personal_field",
    {
      title: "Get a personal field",
      description:
        "Resolve a personal form field from application_details in the user's profile: street, postal_code, city, country, nationality, salutation (in the form's lang), salary_expectation (for the job's role_type: werkstudent, internship or full-time) or date_of_birth; first_name, last_name, email and phone from the personal block; school, degree (both in the form's lang, English by default), field_of_study, graduation_date (expected), study_start_date and current_grade (German scale) of the current, in-progress degree from the education block (it is still running: tick a form's \"ongoing\" box instead of an end date); previous_school, previous_degree (in the form's lang), previous_start_date, previous_end_date, previous_grade (on its own scale) and previous_grade_de (German 1-5 scale) of the completed degree that ended last; employer, job_title, job_start_date and job_end_date of the main job (first experience entry); german_level and english_level (CEFR); notice_period_days; weekly_hours_semester and weekly_hours_breaks (hours a week they can work in the semester and in the lecture-free time); available_until (how long they can work as a student, a phrase such as \"about 2027-05 (end of enrolment)\": count semesters left from it). Dates come as YYYY-MM: write them in the form's format (for example MM.JJJJ). The date of birth is given only when the form requires it (withheld otherwise: leave the field empty). A field the profile leaves empty, or a role type without a salary expectation, is unknown: leave it for the user. Works with or without a run.",
      inputSchema: { field: z.enum(PERSONAL_FIELDS), required, lang, role_type: roleType },
      outputSchema: personalOutput,
      annotations: { readOnlyHint: true },
    },
    ({ field, required, lang, role_type }) =>
      guarded(() =>
        result({ ...personalField(loadApplicationDetails(config.profilePath), { field, required, lang, roleType: role_type }) }),
      ),
  );

  server.registerTool(
    "record_form_value",
    {
      title: "Record a form value",
      description:
        "In phase applying, for a job being applied to: record a value just written into its form, with its source. answers: field is the screening question; the pipeline looks it up again and records the entry, match and confidence (an unknown question is refused: leave it for the user). rule: an optional diversity or disability question the bank does not cover, answered prefer not to say. profile: give profile_field (and lang or role_type where get_personal_field needs them); an unknown or withheld field is refused. story or document: give ref (for example stories/techstaunch.yml#what_i_did or the uploaded file) and your confidence from 0 to 1. written: an answer you wrote yourself to a question answers.yml has no wording for (resolve_questions lists it in write); give ref, what it rests on (answers.yml#<id> for an approved answer that asks the same, profile:<field>, letter, or several joined with +), and your confidence; refused when answers.yml or the rule answers the question. For the first three the record keeps what the source says (resolved) and whether the written value equals it once normalised (matchesResolved), so a translated or reworded option stays visible.",
      inputSchema: {
        job_id: z.string().min(1),
        field: z.string().min(1).describe("The field's label or question as the form shows it."),
        value: z.string().min(1).describe("The value written, or the option chosen."),
        required,
        source: z.enum(VALUE_SOURCES),
        profile_field: z.enum(PERSONAL_FIELDS).optional(),
        lang,
        role_type: roleType,
        ref: z.string().min(1).optional().describe("For source story or document: where the value comes from."),
        confidence: z.number().min(0).max(1).optional().describe("For source story or document: how sure you are, 0 to 1."),
      },
      outputSchema: { value: formValueShape },
    },
    ({ job_id, field, value, required, source, profile_field, lang, role_type, ref, confidence }) =>
      guarded(() =>
        result({
          value: recordFormValue(store, config, {
            jobId: job_id,
            field,
            value,
            required,
            source,
            profileField: profile_field,
            lang,
            roleType: role_type,
            ref,
            confidence,
          }),
        }),
      ),
  );

  server.registerTool(
    "get_form_values",
    {
      title: "Get form values",
      description:
        "Read every value recorded for a job's form in the latest run, in the order written, each with its source, reference, match, confidence and what the source says.",
      inputSchema: { job_id: z.string().min(1) },
      outputSchema: { values: z.array(formValueShape) },
      annotations: { readOnlyHint: true },
    },
    ({ job_id }) => guarded(() => result({ values: store.drafts.formValues(job_id) })),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent };
}

function guarded(fn: () => CallToolResult): CallToolResult {
  try {
    return fn();
  } catch (error) {
    if (error instanceof AnswersError || error instanceof StateError) {
      return { content: [{ type: "text", text: error.message }], isError: true };
    }
    throw error;
  }
}
