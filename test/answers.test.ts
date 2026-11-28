// Issue #15: the answer bank, personal fields and answer provenance. Screening questions
// are answered from answers.yml (exact or normalised match) or written by the agent from
// The user's facts (source written), personal form fields
// only from the profile's application_details, optional diversity and disability
// questions with "prefer not to say"; every value written into a form is recorded with
// its source and confidence.

import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";

import { parse, stringify } from "yaml";

import { DiscoveryKit, PROFILE } from "./discovery-kit.ts";
import type { ToolResult } from "./harness.ts";

const ANSWERS = new URL("./fixtures/answers.yml", import.meta.url).pathname;
const SHIPPED_ANSWERS = new URL("../examples/user-data/answers.yml", import.meta.url).pathname;
const RESUMES = new URL("./fixtures/resumes/", import.meta.url).pathname;
const NODE_MODULES = new URL("../node_modules", import.meta.url).pathname;

const DOCUMENTS = new URL("./fixtures/documents/", import.meta.url).pathname;
const DOCUMENTS_CONFIG = new URL("./fixtures/documents.yml", import.meta.url).pathname;

const kit = new DiscoveryKit();
// Stands in for the Greenhouse job board in next_application's open check: every posting is open.
let board: Server;
let boardUrl = "";
before(async () => {
  await kit.before();
  board = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<h1>Apply</h1>"));
  await new Promise<void>((resolve) => board.listen(0, "127.0.0.1", resolve));
  boardUrl = `http://127.0.0.1:${(board.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => board.close(() => resolve()));
  await kit.after();
});
afterEach(() => kit.afterEach());

interface Lookup {
  status: string;
  answer: string | null;
  source: string | null;
  ref: string | null;
  match: string | null;
  confidence: number | null;
  reason: string | null;
}

interface Personal {
  status: string;
  value: string | null;
  source: string;
  ref: string;
  confidence: number | null;
  reason: string | null;
}

interface FormValue {
  jobId: string;
  field: string;
  value: string;
  required: boolean;
  source: string;
  ref: string;
  match: string | null;
  confidence: number;
  resolved: string | null;
  matchesResolved: boolean | null;
  at: string;
}

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-answers-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A copy of the test profile with its application_details changed by `edit`. */
function profileWith(t: TestContext, edit: (details: Record<string, unknown>, doc: Record<string, unknown>) => void): string {
  const doc = parse(readFileSync(PROFILE, "utf8")) as Record<string, unknown>;
  edit(doc["application_details"] as Record<string, unknown>, doc);
  const path = join(scratch(t), "profile.yml");
  writeFileSync(path, stringify(doc));
  return path;
}

function refused(res: ToolResult, pattern: RegExp): void {
  assert.equal(res.isError, true, `expected a refusal, got ${res.text}`);
  assert.match(res.text, pattern);
}

async function lookup(question: string, required: boolean): Promise<Lookup> {
  return (await kit.ok("lookup_answer", { question, required })) as unknown as Lookup;
}

async function personal(args: Record<string, unknown>): Promise<Personal> {
  return (await kit.ok("get_personal_field", args)) as unknown as Personal;
}

describe("lookup_answer", () => {
  test("an exact question returns the approved answer with its entry", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    assert.deepEqual(await lookup("Do you require visa sponsorship?", true), {
      status: "answered",
      answer: "No",
      source: "answers",
      ref: "visa-sponsorship",
      match: "exact",
      confidence: 1,
      reason: null,
    });
    // Works without a run; any variant of the entry counts.
    const de = await lookup("Benötigen Sie ein Visum für die Arbeit in Deutschland?", false);
    assert.equal(de.answer, "No");
    assert.equal(de.match, "exact");
  });

  test("a question that differs only in case, punctuation, spacing, accents or a required marker is a normalised match", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    for (const question of [
      "do you require VISA sponsorship",
      "  Do you require visa-sponsorship? *",
      "Do you require visa sponsorship? (required)",
      "Benotigen Sie ein Visum fur die Arbeit in Deutschland",
    ]) {
      const res = await lookup(question, true);
      assert.deepEqual(
        { status: res.status, answer: res.answer, ref: res.ref, match: res.match, confidence: res.confidence },
        { status: "answered", answer: "No", ref: "visa-sponsorship", match: "normalised", confidence: 0.9 },
        question,
      );
    }
  });

  test("a word split or joined by a hyphen or a space is still a normalised match", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const res = await lookup("What is your notice-period", true);
    assert.deepEqual([res.status, res.ref, res.match], ["answered", "notice-period", "normalised"]);
  });

  test("anything else is unknown to the bank, never a near guess", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    for (const question of [
      "Do you require visa sponsorship now or in the future?",
      "Will you require sponsorship?",
      "What are your salary expectations?",
    ]) {
      assert.deepEqual(
        await lookup(question, true),
        {
          status: "unknown",
          answer: null,
          source: null,
          ref: null,
          match: null,
          confidence: null,
          reason:
            "No entry in answers.yml has this wording. Write the answer yourself from the user's facts (an answers.yml entry that asks the same in other words or another language, the personal fields, the staged letter text) and record it with source written; flag the job only when the question is required and nothing you were given answers it.",
        },
        question,
      );
    }
  });

  test("optional diversity and disability questions the bank does not cover are answered prefer not to say", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    for (const question of [
      "What is your gender identity?",
      "Race/Ethnicity",
      "Do you have a disability?",
      "Veteran status",
      "Sexual orientation",
      "Geschlecht",
      "Liegt eine Schwerbehinderung vor?",
    ]) {
      assert.deepEqual(
        await lookup(question, false),
        {
          status: "answered",
          answer: "Prefer not to say",
          source: "rule",
          ref: "optional-diversity",
          match: null,
          confidence: 1,
          reason: null,
        },
        question,
      );
    }
  });

  test("The user's bank answer to a diversity question is used whether it is required or not", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const required = await lookup("Gender", true);
    assert.deepEqual([required.answer, required.source, required.ref, required.match], ["Male", "answers", "gender-on-file", "exact"]);
    const optional = await lookup("Gender (optional)", false);
    assert.deepEqual([optional.answer, optional.source, optional.ref, optional.match], ["Male", "answers", "gender-on-file", "normalised"]);
  });

  test("the example answers.yml loads and gives its answers; diversity questions it leaves out follow the rule", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: SHIPPED_ANSWERS });
    for (const [question, required, answer, ref] of [
      ["How did you hear about this job?", true, "Job board (Jobbörse)", "heard-about-us"],
      ["Wie haben Sie von dieser Stelle erfahren? *", false, "Job board (Jobbörse)", "heard-about-us"],
      ["Benötigen Sie ein Visum?", true, "Nein, ich bin EU-Bürger.", "work-permit-de"],
      ["When can you start?", true, "In two weeks", "start-date-en"],
    ] as const) {
      const res = await lookup(question, required);
      assert.deepEqual([res.answer, res.source, res.ref], [answer, "answers", ref], question);
    }
    assert.equal((await lookup("Veteran status", false)).source, "rule");
    assert.equal((await lookup("Veteran status", true)).status, "unknown");
  });

  test("a required diversity question the bank does not cover is unknown", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    assert.equal((await lookup("Do you have a disability?", true)).status, "unknown");
  });

  test("answers saved to answers.yml are used without a restart", async (t) => {
    const path = join(scratch(t), "answers.yml");
    writeFileSync(path, "answers: []\n");
    await kit.startServer({ AUTOPILOT_ANSWERS: path });
    assert.equal((await lookup("What is your notice period?", true)).status, "unknown");

    writeFileSync(path, stringify({ answers: [{ id: "notice", questions: ["What is your notice period?"], answer: "Two weeks" }] }));
    assert.equal((await lookup("What is your notice period?", true)).answer, "Two weeks");
  });

  test("refuses an answers.yml that is missing, malformed or ambiguous", async (t) => {
    const dir = scratch(t);
    const path = join(dir, "answers.yml");
    await kit.startServer({ AUTOPILOT_ANSWERS: path });
    refused(await kit.h.call("lookup_answer", { question: "Gender", required: true }), /Cannot read answers from .*answers\.yml/);

    writeFileSync(path, stringify({ answers: [{ id: "a", questions: [], answer: "x" }] }));
    refused(await kit.h.call("lookup_answer", { question: "Gender", required: true }), /answers\[0\] \(a\) needs at least one question/);

    writeFileSync(path, stringify({ answers: [{ id: "a", questions: ["Q"], answer: "" }] }));
    refused(await kit.h.call("lookup_answer", { question: "Gender", required: true }), /answers\[0\] \(a\) needs an answer/);

    writeFileSync(
      path,
      stringify({
        answers: [
          { id: "start", questions: ["When can you start?"], answer: "In two weeks" },
          { id: "start-date", questions: ["When can you START"], answer: "1 December" },
        ],
      }),
    );
    refused(
      await kit.h.call("lookup_answer", { question: "Gender", required: true }),
      /"When can you START" in start-date matches "When can you start\?" in start/,
    );

    writeFileSync(path, stringify({ answers: [{ id: "a", questions: ["Q"], answer: "x" }, { id: "a", questions: ["R"], answer: "y" }] }));
    refused(await kit.h.call("lookup_answer", { question: "Gender", required: true }), /id a is used twice/);
  });
});

describe("get_personal_field", () => {
  test("name, email and phone come from the profile's personal block", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const got = await Promise.all(["first_name", "last_name", "email", "phone"].map((field) => personal({ field, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "Alex", "personal.first_name"],
      ["answered", "Muster", "personal.last_name"],
      ["answered", "alex@example.test", "personal.email"],
      ["answered", "+49 000 0000", "personal.phone"],
    ]);
  });

  test("school, degree and graduation date come from the in-progress degree in the education block, in the form's language", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const asks = [
      { field: "school" },
      { field: "degree" },
      { field: "school", lang: "de" },
      { field: "degree", lang: "de" },
      { field: "graduation_date" },
      { field: "field_of_study" },
    ];
    const got = await Promise.all(asks.map((a) => personal({ ...a, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "Hof University of Applied Sciences", "education.institution"],
      ["answered", "Master of Science in AI & Robotics", "education.degree"],
      ["answered", "Hochschule Hof, Bayern", "education.institution_de"],
      ["answered", "M.Sc. AI and Robotics", "education.degree_de"],
      ["answered", "2027-05", "education.expected_graduation"],
      ["unknown", null, "education.field_of_study"],
    ]);
  });

  test("the current degree's start date and grade come from its education entry", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const got = await Promise.all(["study_start_date", "current_grade"].map((field) => personal({ field, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "2025-03", "education.start_date"],
      ["answered", "1.8", "education.grading.current_gpa"],
    ]);
  });

  test("the previous degree is the completed one that ended last, with its grade on both scales", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const asks = [
      { field: "previous_school" },
      { field: "previous_degree" },
      { field: "previous_degree", lang: "de" },
      { field: "previous_start_date" },
      { field: "previous_end_date" },
      { field: "previous_grade" },
      { field: "previous_grade_de" },
    ];
    const got = await Promise.all(asks.map((a) => personal({ ...a, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "Example University", "education.bsc.institution"],
      ["answered", "Bachelor of Engineering", "education.bsc.degree"],
      ["answered", "B.Eng.", "education.bsc.degree_de"],
      ["answered", "2019-08", "education.bsc.start_date"],
      ["answered", "2023-06", "education.bsc.end_date"],
      ["answered", "9.01", "education.bsc.grading.final_cgpa"],
      ["answered", "1.2", "education.bsc.grading.german_equivalent"],
    ]);
  });

  test("the main job is the first experience entry", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const fields = ["employer", "job_title", "job_start_date", "job_end_date"];
    const got = await Promise.all(fields.map((field) => personal({ field, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "Example GmbH", "experience.examplejob.company"],
      ["answered", "Software Engineer", "experience.examplejob.title"],
      ["answered", "2024-07", "experience.examplejob.start_date"],
      ["answered", "2025-03", "experience.examplejob.end_date"],
    ]);
  });

  test("language levels come from the languages list, the notice period from logistics", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const got = await Promise.all(["german_level", "english_level", "notice_period_days"].map((field) => personal({ field, required: true })));
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "B2", "languages.German.cefr"],
      ["answered", "C1", "languages.English.cefr"],
      ["answered", "14", "logistics.earliest_start.notice_days"],
    ]);
  });

  test("weekly hours and how long they can work as a student come from logistics", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const got = await Promise.all(
      ["weekly_hours_semester", "weekly_hours_breaks", "available_until"].map((field) => personal({ field, required: true })),
    );
    assert.deepEqual(got.map((g) => [g.status, g.value, g.ref]), [
      ["answered", "20", "logistics.weekly_hours.semester"],
      ["answered", "40", "logistics.weekly_hours.breaks"],
      ["answered", "about 2027-05 (end of enrolment)", "logistics.study_end.available_as_student_until"],
    ]);
  });

  test("address parts and nationality come from application_details", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    assert.deepEqual(await personal({ field: "street", required: true }), {
      status: "answered",
      value: "Teststraße 1",
      source: "profile",
      ref: "application_details.address.street",
      confidence: 1,
      reason: null,
    });
    const postal = await personal({ field: "postal_code", required: true });
    assert.equal(postal.value, "95028", "a number in the profile is returned as text");
    assert.equal((await personal({ field: "city", required: false })).value, "Hof");
    assert.equal((await personal({ field: "country", required: true })).value, "Germany");
    const nationality = await personal({ field: "nationality", required: true });
    assert.deepEqual([nationality.value, nationality.ref], ["Exampleland", "application_details.nationality"]);
  });

  test("the salutation follows the form's language", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const de = await personal({ field: "salutation", required: true, lang: "de" });
    assert.deepEqual([de.value, de.ref], ["Herr", "application_details.salutation.de"]);
    assert.equal((await personal({ field: "salutation", required: true, lang: "en" })).value, "Mr");
    refused(await kit.h.call("get_personal_field", { field: "salutation", required: true }), /salutation needs lang/);
  });

  test("the salary expectation follows the role type", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    const ws = await personal({ field: "salary_expectation", required: true, role_type: "werkstudent" });
    assert.deepEqual([ws.value, ws.ref], ["15 €/h", "application_details.salary_expectation.werkstudent"]);
    assert.equal((await personal({ field: "salary_expectation", required: true, role_type: "internship" })).value, "2800 €/month");

    // Filled in as "", so the job is left for the user.
    const ft = await personal({ field: "salary_expectation", required: true, role_type: "full-time" });
    assert.deepEqual(
      { status: ft.status, value: ft.value, ref: ft.ref, confidence: ft.confidence, reason: ft.reason },
      {
        status: "unknown",
        value: null,
        ref: "application_details.salary_expectation.full_time",
        confidence: null,
        reason: "application_details.salary_expectation.full_time is not filled in the profile; leave the field for the user.",
      },
    );
    const thesis = await personal({ field: "salary_expectation", required: true, role_type: "thesis" });
    assert.equal(thesis.status, "unknown");
    assert.equal(thesis.reason, "The profile has no salary expectation for role type thesis; leave the field for the user.");
    refused(await kit.h.call("get_personal_field", { field: "salary_expectation", required: true }), /salary_expectation needs role_type/);
  });

  test("the date of birth is given only when the form requires it", async () => {
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS });
    assert.deepEqual(await personal({ field: "date_of_birth", required: false }), {
      status: "withheld",
      value: null,
      source: "profile",
      ref: "application_details.date_of_birth",
      confidence: null,
      reason: "The date of birth is entered only when the form requires it; leave the field empty.",
    });
    assert.equal((await personal({ field: "date_of_birth", required: true })).value, "2000-01-31");
  });

  test("an unfilled field is unknown, and a profile without application_details is refused", async (t) => {
    const unfilled = profileWith(t, (d) => {
      d["nationality"] = "";
      (d["address"] as Record<string, unknown>)["street"] = null;
    });
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS, AUTOPILOT_PROFILE: unfilled });
    assert.equal((await personal({ field: "nationality", required: true })).status, "unknown");
    assert.equal((await personal({ field: "street", required: true })).status, "unknown");
    await kit.h.dispose();

    const without = profileWith(t, (_d, doc) => delete doc["application_details"]);
    await kit.startServer({ AUTOPILOT_ANSWERS: ANSWERS, AUTOPILOT_PROFILE: without });
    refused(await kit.h.call("get_personal_field", { field: "city", required: true }), /has no application_details block/);
  });
});

// Provenance needs a job in state applying: tailoring and the gate release it, and
// next_application hands it to the browser agent.

function resumesCopy(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-resumes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(RESUMES, dir, { recursive: true });
  symlinkSync(NODE_MODULES, join(dir, "node_modules"));
  return dir;
}

/** Brings one acme job through tailoring and the gate to released, in phase applying. */
async function released(t: TestContext): Promise<string> {
  const staging = mkdtempSync(join(tmpdir(), "autopilot-staging-"));
  t.after(() => rmSync(staging, { recursive: true, force: true }));
  await kit.startServer({
    AUTOPILOT_RESUMES: resumesCopy(t),
    AUTOPILOT_ANSWERS: ANSWERS,
    AUTOPILOT_DOCUMENTS: DOCUMENTS,
    AUTOPILOT_DOCUMENTS_CONFIG: DOCUMENTS_CONFIG,
    AUTOPILOT_STAGING: staging,
    AUTOPILOT_GREENHOUSE_BOARDS: boardUrl,
  });
  await kit.ok("start_run");
  await kit.ok("complete_phase", { phase: "warm-up" });
  await kit.discover("acme");
  await kit.ok("complete_phase", { phase: "discovery" });
  await kit.ok("select_jobs", { limit: 1 });
  await kit.ok("complete_phase", { phase: "selection" });

  const agent = "agent-1";
  const job = (await kit.ok("next_job", { agent }))["job"] as { id: string };
  await kit.ok("record_job_posting", {
    agent,
    job_id: job.id,
    front_matter: {
      city: "Nuremberg",
      work_mode: "hybrid",
      role_type: "werkstudent",
      hours_per_week: 20,
      start: "asap",
      duration_months: null,
      german_required: "B2",
      english_required: "C1",
      posting_language: "en",
      must_haves: ["Python experience", "Works well in a team"],
      nice_to_haves: [],
      responsibilities: ["Build ML pipelines"],
      screener: { who: "Tech lead", worries: ["Python on day one?"] },
      contact: null,
    },
  });
  await kit.ok("run_cv", { agent, job_id: job.id, command: "fit" });
  await kit.ok("record_fit", {
    agent,
    job_id: job.id,
    judgements: [{ must: "Works well in a team", status: "have", evidence: "stories/techstaunch.yml#what_i_did" }],
    verdict: "apply",
    reason: "Python and team work covered.",
  });
  for (const command of ["select", "check-truth", "build", "ats-check"]) await kit.ok("run_cv", { agent, job_id: job.id, command });
  await kit.ok("finish_draft", { agent, job_id: job.id, outcome: "drafted" });
  const gated = (await kit.ok("gate_jobs"))["jobs"] as { id: string; state: string }[];
  assert.deepEqual(gated.map((g) => g.state), ["released"]);
  await kit.ok("complete_phase", { phase: "tailoring" });
  return job.id;
}

/** Hands the released job to the browser agent, which moves it to applying. */
async function startApplying(jobId: string): Promise<void> {
  const handed = (await kit.ok("next_application", { agent: "browser" }))["job"] as { id: string } | null;
  assert.equal(handed?.id, jobId);
}

async function record(args: Record<string, unknown>): Promise<FormValue> {
  return (await kit.ok("record_form_value", args))["value"] as FormValue;
}

async function formValues(jobId: string): Promise<FormValue[]> {
  return (await kit.ok("get_form_values", { job_id: jobId }))["values"] as FormValue[];
}

describe("record_form_value and get_form_values", () => {
  test("record each written value with its source and confidence, readable after a restart", async (t) => {
    const jobId = await released(t);
    await startApplying(jobId);

    const bank = await record({
      job_id: jobId,
      field: "do you require visa sponsorship",
      value: "No",
      required: true,
      source: "answers",
    });
    assert.deepEqual(
      { ...bank, at: undefined },
      {
        jobId,
        field: "do you require visa sponsorship",
        value: "No",
        required: true,
        source: "answers",
        ref: "visa-sponsorship",
        match: "normalised",
        confidence: 0.9,
        resolved: "No",
        matchesResolved: true,
        at: undefined,
      },
    );
    await record({ job_id: jobId, field: "Anrede", value: "Herr", required: true, source: "profile", profile_field: "salutation", lang: "de" });
    // A value written differently from what was resolved is kept, and marked for review.
    await record({
      job_id: jobId,
      field: "Expected salary",
      value: "16 €/h",
      required: false,
      source: "profile",
      profile_field: "salary_expectation",
      role_type: "werkstudent",
    });
    await record({ job_id: jobId, field: "Veteran status", value: "Decline to self-identify", required: false, source: "rule" });
    await record({
      job_id: jobId,
      field: "Describe a project you are proud of",
      value: "Built a RAG assistant for support tickets.",
      required: false,
      source: "story",
      ref: "stories/techstaunch.yml#what_i_did",
      confidence: 0.7,
    });
    await record({ job_id: jobId, field: "Resume", value: "cv.pdf", required: true, source: "document", ref: "applications/Acme/cv.pdf", confidence: 1 });
    // A question the bank has no wording for, answered by the agent from the user's facts.
    await record({
      job_id: jobId,
      field: "Wie wurden Sie auf uns aufmerksam?",
      value: "Jobbörse",
      required: true,
      source: "written",
      ref: "answers.yml#heard-about-us",
      confidence: 0.9,
    });

    await kit.h.restart();
    const values = await formValues(jobId);
    assert.deepEqual(
      values.map((v) => [v.field, v.source, v.ref, v.match, v.confidence, v.resolved, v.matchesResolved]),
      [
        ["do you require visa sponsorship", "answers", "visa-sponsorship", "normalised", 0.9, "No", true],
        ["Anrede", "profile", "application_details.salutation.de", null, 1, "Herr", true],
        ["Expected salary", "profile", "application_details.salary_expectation.werkstudent", null, 1, "15 €/h", false],
        ["Veteran status", "rule", "optional-diversity", null, 1, "Prefer not to say", false],
        ["Describe a project you are proud of", "story", "stories/techstaunch.yml#what_i_did", null, 0.7, null, null],
        ["Resume", "document", "applications/Acme/cv.pdf", null, 1, null, null],
        ["Wie wurden Sie auf uns aufmerksam?", "written", "answers.yml#heard-about-us", null, 0.9, null, null],
      ],
    );
    assert.ok(values.every((v) => v.jobId === jobId && typeof v.at === "string"));
    assert.deepEqual(await formValues("job-nothing-recorded"), []);
  });

  test("an unknown question cannot be recorded as the bank's, nor an unfilled profile field as the profile's", async (t) => {
    const jobId = await released(t);
    await startApplying(jobId);

    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Will you require sponsorship?", value: "No", required: true, source: "answers" }),
      /No entry in answers\.yml has this wording/,
    );
    refused(
      await kit.h.call("record_form_value", {
        job_id: jobId,
        field: "Salary",
        value: "50000",
        required: true,
        source: "profile",
        profile_field: "salary_expectation",
        role_type: "full-time",
      }),
      /salary_expectation\.full_time is not filled/,
    );
    refused(
      await kit.h.call("record_form_value", {
        job_id: jobId,
        field: "Date of birth",
        value: "2000-01-31",
        required: false,
        source: "profile",
        profile_field: "date_of_birth",
      }),
      /only when the form requires it/,
    );
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Do you have a disability?", value: "Prefer not to say", required: true, source: "rule" }),
      /not an optional diversity or disability question/,
    );
    // The user's own answer covers this optional gender question, so prefer not to say does not apply.
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Gender (optional)", value: "Prefer not to say", required: false, source: "rule" }),
      /has the user's answer in answers\.yml \(gender-on-file\); record it with source answers/,
    );
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "City", value: "Hof", required: true, source: "profile" }),
      /source profile needs profile_field/,
    );
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Why us?", value: "Because.", required: true, source: "story" }),
      /source story needs ref and confidence/,
    );
    // A written answer says what it rests on, and never stands in for one the bank or the rule gives.
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Will you require sponsorship?", value: "No", required: true, source: "written" }),
      /source written needs ref \(what it rests on\) and confidence/,
    );
    refused(
      await kit.h.call("record_form_value", {
        job_id: jobId,
        field: "What is your notice period?",
        value: "2 weeks",
        required: true,
        source: "written",
        ref: "profile:notice_period_days",
        confidence: 0.8,
      }),
      /has the user's answer in answers\.yml \(notice-period\); record it with source answers/,
    );
    refused(
      await kit.h.call("record_form_value", { job_id: jobId, field: "Veteran status", value: "No", required: false, source: "written", ref: "judgement", confidence: 0.5 }),
      /answered by rule; record it with source rule/,
    );
    assert.deepEqual(await formValues(jobId), []);
  });

  test("values are recorded only for a job being applied to, in phase applying", async (t) => {
    const jobId = await released(t);
    const args = { job_id: jobId, field: "What is your notice period?", value: "Two weeks", required: true, source: "answers" };

    refused(await kit.h.call("record_form_value", args), new RegExp(`Job ${jobId} is released, not applying`));
    refused(await kit.h.call("record_form_value", { ...args, job_id: "job-unknown" }), /Job job-unknown is not part of run/);

    await startApplying(jobId);
    await kit.ok("stop_run");
    refused(await kit.h.call("record_form_value", args), /stopped/);
    await kit.ok("resume_run");
    assert.equal((await record(args)).ref, "notice-period");
  });
});
