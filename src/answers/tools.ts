// The answer tools of the pipeline server (issue #15): look up a screening question in
// the answer bank, resolve a personal field from the profile, record each value written
// into a form with its provenance, and read those records back.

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

export function registerAnswerTools(server: McpServer, store: RunStore, config: AnswersConfig): void {
  server.registerTool(
    "lookup_answer",
    {
      title: "Look up a screening answer",
      description:
        "Answer a screening question from Harsh's approved answers.yml: a question equal to one of an entry's variants (exact, confidence 1), or equal once case, accents, punctuation, spacing and required/optional markers are ignored (normalised, confidence 0.9), returns the entry's answer and id. Harsh's bank answers are used for every question they cover, demographic ones included, required or not. Anything else is unknown: leave the question for Harsh and flag the job, never guess; except that an optional (not required) diversity or disability question the bank does not cover (gender, ethnicity, disability, veteran status, sexual orientation, Geschlecht, Schwerbehinderung) is answered \"Prefer not to say\" by rule: pick the form's equivalent option, such as \"Decline to self-identify\" or \"Keine Angabe\". answers.yml is read on every call. Works with or without a run.",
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
        "Resolve a personal form field from application_details in Harsh's profile: street, postal_code, city, country, nationality, salutation (in the form's lang), salary_expectation (for the job's role_type: werkstudent, internship or full-time) or date_of_birth; first_name, last_name, email and phone from the personal block; school, degree (both in the form's lang, English by default), field_of_study and graduation_date (expected) of the current, in-progress degree from the education block. The date of birth is given only when the form requires it (withheld otherwise: leave the field empty). A field the profile leaves empty, or a role type without a salary expectation, is unknown: leave it for Harsh. Works with or without a run.",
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
        "In phase applying, for a job being applied to: record a value just written into its form, with its source. answers: field is the screening question; the pipeline looks it up again and records the entry, match and confidence (an unknown question is refused: leave it for Harsh). rule: an optional diversity or disability question the bank does not cover, answered prefer not to say. profile: give profile_field (and lang or role_type where get_personal_field needs them); an unknown or withheld field is refused. story or document: give ref (for example stories/techstaunch.yml#what_i_did or the uploaded file) and your confidence from 0 to 1. For the first three the record keeps what the source says (resolved) and whether the written value equals it once normalised (matchesResolved), so a translated or reworded option stays visible.",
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
    ({ job_id }) => guarded(() => result({ values: store.formValues(job_id) })),
  );
}

function result(structuredContent: Record<string, unknown>): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(structuredContent, null, 2) }], structuredContent };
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
