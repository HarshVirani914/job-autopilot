// Applying as a stage an agent works: what its task hands out, counting the pages, answering
// screening questions, the one clearance to click Submit, and the proof of a submission. Owns
// what an application records while it is filled in. It reads the runbooks, the answer bank,
// the staged documents and the open page; job moves, leases and the browser itself are not its
// business.

import { park } from "../stages.ts";
import { routeOf } from "../routes.ts";
import { boardsOf, stopBoard, useBoard, type Boards } from "../boards.ts";
import { WARNING_KINDS } from "../../pacing/config.ts";
import { checkEasyApplyReview, EASY_APPLY } from "../../applying/classify-page.ts";
import { loadPipelineConfig } from "../../pacing/config.ts";
import { accountCommands, type Accounts } from "./accounts.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";

import { isDiversityQuestion, loadAnswers, lookupAnswer, normalise } from "../../answers/bank.ts";
import { FORM_LANGS, loadApplicationDetails, PERSONAL_FIELDS, personalField, ROLE_TYPES, type FormLang, type RoleType } from "../../answers/personal.ts";
import { resolveValue, VALUE_SOURCES, type WrittenValue } from "../../answers/resolve.ts";
import type { Mail } from "../../accounts/mail.ts";
import { confirmationMail } from "../../replies/confirmation.ts";
import { answerShape, attemptOf, keepAttempt, proofShape, type Answered, type Attempt, type Proof } from "../attempts.ts";
import { addressesOf, keepConfirmation, readMails, trackSent, type Mailbox } from "../replies.ts";
import { capturePage, belongs, decodePng, type PageBrowser } from "../../applying/page.ts";
import { ApplyingError, applyOrigins, describeSuccess, GENERIC, isSuccess, loadRunbook, rewrite, type Runbook } from "../../applying/runbook.ts";
import { type DataPaths } from "../../config/data-dir.ts";
import { readStaging } from "../../documents/stage-files.ts";
import { Settings } from "../../settings/store.ts";
import { errorMessage } from "../../util/error.ts";
import type { Places } from "../command.ts";
import { userPaths } from "../facts.ts";
import { eventsOf } from "../events.ts";
import { ledgerJob } from "../ledger.ts";
import { environmentOf } from "../preflight/preflight.ts";
import { Refusal } from "../refusal.ts";
import { findRun, type Change } from "../runs.ts";
import { postingOfJob } from "../sourcing-store.ts";
import type { Task } from "../tasks.ts";
import type { AgentStage } from "./stage.ts";

interface Form {
  paths: DataPaths;
  runbooksDir: string;
  stagingDir: string;
  proofDir: string;
  origins: Partial<Record<string, string>>;
  browser: PageBrowser | null;
  accounts: Accounts;
  boards: Boards;
  mail: Mailbox | null;
  /** The addresses employer mail is read from, looked up when asked. */
  addresses: () => string[];
}

function formPlaces(places: Places): Form {
  const settings = Settings.open(places.dataDir);
  try {
    const env = environmentOf(places, settings);
    return {
      paths: userPaths(places.dataDir, env),
      runbooksDir: env["AUTOPILOT_RUNBOOKS"] || "runbooks",
      stagingDir: env["AUTOPILOT_STAGING"] || "runs/staging",
      proofDir: env["AUTOPILOT_PROOF"] || "runs/proof",
      origins: applyOrigins(env),
      browser: places.browser ?? null,
      boards: boardsOf(places),
      mail: places.mail ?? null,
      addresses: () => addressesOf(places, new Date()),
      accounts: places.accounts
        ? { vault: places.accounts.vault, browser: places.browser ?? null, mail: places.accounts.mail?.source ?? null, mailFrom: places.accounts.mail?.senders ?? {}, addresses: ((a) => () => a)(loadPipelineConfig(settings).accounts) }
        : null,
    };
  } finally {
    settings.close();
  }
}

function current(db: DatabaseSync, task: Task): Attempt {
  const attempt = attemptOf(db, task.jobId);
  return attempt.task === task.id ? attempt : { ...attempt, task: task.id, steps: [] };
}

/** What the job's staging pass recorded. */
function staged(db: DatabaseSync, jobId: string): { system: string; folder: string } {
  const row = db.prepare("SELECT produced FROM core_job_passes WHERE number = ? AND stage = 'staged' ORDER BY id DESC LIMIT 1").get(Number(jobId.slice(4))) as { produced: string } | undefined;
  if (!row) throw new Refusal(`Job ${jobId} was never staged.`);
  return JSON.parse(row.produced) as { system: string; folder: string };
}

function target(db: DatabaseSync, task: Task, form: Form): { system: string; applyUrl: string; runbook: Runbook } {
  const { system } = staged(db, task.jobId);
  const runbook = loadRunbook(form.runbooksDir, system) ?? loadRunbook(form.runbooksDir, GENERIC);
  if (!runbook) throw new Refusal(`There is no runbook for ${system}, and no generic one.`);
  const { posting } = postingOfJob(db, task.runId, task.jobId);
  return { system, applyUrl: rewrite(form.origins, runbook, posting.applyUrl), runbook };
}

const handed = z.strictObject({
  title: z.string(),
  company: z.string(),
  location: z.string(),
  system: z.string(),
  applyUrl: z.string(),
  runbook: z.record(z.string(), z.unknown()),
  /** The staged uploads, as the browser may pick them up. */
  documents: z.record(z.string(), z.unknown()),
  personal: z.array(z.strictObject({ field: z.string(), status: z.string(), value: z.string().nullable() })),
  dryRun: z.boolean(),
  /** When Submit was clicked in an earlier attempt: then never click it again. */
  submitClickedAt: z.string().nullable(),
  /** What the user said when they last handed the job back; follow it for this job, within the runbook. */
  note: z.string().nullable(),
});

/** A profile or answer bank that cannot be read is a refusal with its words, not a failure of the service. */
function refusing<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new Refusal(errorMessage(error));
  }
}

function handBackNote(db: DatabaseSync, jobId: string): string | null {
  const note = eventsOf(db, { kind: "job", id: jobId }).findLast((e) => e.kind === "job_handed_back")?.reason;
  return note === undefined || note === "no reason given" ? null : note;
}

function handOut(c: Change, task: Task, form: Form): z.infer<typeof handed> {
  const { posting } = postingOfJob(c.db, task.runId, task.jobId);
  const { system, applyUrl, runbook } = target(c.db, task, form);
  const staging = readStaging({ stagingDir: form.stagingDir }, task.jobId);
  if (!staging) throw new Refusal(`The documents of job ${task.jobId} are not in the staging folder yet; ask again shortly.`);
  const row = c.db.prepare("SELECT front_matter FROM core_applications WHERE job = ?").get(Number(task.jobId.slice(4))) as { front_matter: string | null } | undefined;
  const fm = row?.front_matter ? (JSON.parse(row.front_matter) as Record<string, unknown>) : {};
  const language = fm["posting_language"] === "de" || fm["posting_language"] === "en" ? (fm["posting_language"] as FormLang) : undefined;
  const roleType = typeof fm["role_type"] === "string" ? (fm["role_type"] as RoleType) : undefined;
  const details = refusing(() => loadApplicationDetails(form.paths.profilePath));
  const personal = PERSONAL_FIELDS.map((field) => {
    const v = personalField(details, { field, required: false, lang: language, roleType });
    return { field, status: v.status, value: v.value };
  });
  return {
    title: posting.title,
    company: posting.company,
    location: posting.location,
    system,
    applyUrl,
    runbook: { ...runbook },
    documents: { ...staging },
    personal,
    dryRun: findRun(c.db, task.runId).dryRun,
    submitClickedAt: attemptOf(c.db, task.jobId).submitClickedAt,
    note: handBackNote(c.db, task.jobId),
  };
}

function countStep(c: Change, task: Task, form: Form, url: string): { steps: number; stepCap: number; stop: boolean } {
  const { runbook } = target(c.db, task, form);
  const attempt = current(c.db, task);
  const steps = [...attempt.steps, url];
  keepAttempt(c.db, task.jobId, { ...attempt, steps });
  return { steps: steps.length, stepCap: runbook.stepCap, stop: steps.length > runbook.stepCap };
}

/** Records one value written into the form; refused when its source does not back it. */
function recordValue(c: Change, task: Task, form: Form, value: WrittenValue): Answered {
  if (isDiversityQuestion(value.field) && value.source !== "answers" && value.source !== "rule") {
    throw new Refusal(`"${value.field}" is a diversity question, which only the user's answer bank or the rule answers; when it is required and the bank has nothing, report the task needs_you.`);
  }
  const resolved = refusing(() => resolveValue(form.paths, value));
  const answered: Answered = {
    field: value.field,
    value: value.value,
    required: value.required,
    source: value.source,
    ref: resolved.ref,
    confidence: resolved.confidence,
    resolved: resolved.resolved,
    matchesResolved: resolved.resolved === null ? null : normalise(resolved.resolved) === normalise(value.value),
  };
  const attempt = current(c.db, task);
  keepAttempt(c.db, task.jobId, { ...attempt, answers: [...attempt.answers.filter((a) => a.field !== value.field), answered] });
  return answered;
}

type Clearance = { submit: boolean; dryRun: boolean; submitClickedAt: string | null };

/** Refused when Submit may not be clicked at all; returns what the attempt holds. */
function mayClear(c: Change, task: Task, form: Form): Attempt {
  const { runbook } = target(c.db, task, form);
  const attempt = current(c.db, task);
  if (attempt.submitClickedAt) {
    throw new Refusal(`Submit was already clicked for job ${task.jobId} at ${attempt.submitClickedAt}; never click it again. Check whether the page is the confirmation (record_submission), or report the task needs_you.`);
  }
  if (attempt.steps.length > runbook.stepCap) throw new Refusal(`Job ${task.jobId} is past the step cap of ${runbook.stepCap}; report the task needs_you.`);
  return attempt;
}

/** Easy Apply: the review step must show the job's own CV, never one LinkedIn keeps from before. */
function startReview(c: Change, task: Task, form: Form) {
  mayClear(c, task, form);
  const { system, applyUrl } = target(c.db, task, form);
  return { review: system === EASY_APPLY, browser: form.browser, stagingDir: form.stagingDir, app: { jobId: task.jobId, applyUrl }, form };
}

async function review(started: ReturnType<typeof startReview>): Promise<Form> {
  if (started.review) {
    await checkEasyApplyReview(started.browser, started.stagingDir, started.app).catch((error: unknown) => {
      if (error instanceof ApplyingError) throw new Refusal(error.message);
      throw error;
    });
  }
  return started.form;
}

function clearToSubmit(c: Change, task: Task, form: Form): Clearance {
  const attempt = mayClear(c, task, form);
  if (findRun(c.db, task.runId).dryRun) {
    keepAttempt(c.db, task.jobId, { ...attempt, dryRun: task.runId });
    return { submit: false, dryRun: true, submitClickedAt: null };
  }
  // An application made on a board counts against its cap and pacing before the click.
  const site = routeOf(c.db, task.jobId)?.site;
  if (site) useBoard(form.boards, c.at, site, "apply");
  keepAttempt(c.db, task.jobId, { ...attempt, submitClickedAt: c.at });
  return { submit: true, dryRun: false, submitClickedAt: c.at };
}

interface Proving {
  browser: PageBrowser;
  runbook: Runbook;
  applyUrl: string;
  folder: string;
  jobId: string;
  company: string;
  submitted: Date;
  now: Date;
  mail: Mailbox | null;
  addresses: string[];
  /** Mails read before, which are never opened again. */
  read: Set<string>;
}

function startProof(c: Change, task: Task, form: Form): Proving {
  const { submitClickedAt } = attemptOf(c.db, task.jobId);
  if (!submitClickedAt) throw new Refusal(`Job ${task.jobId} was never cleared to submit; call ready_to_submit before clicking Submit.`);
  if (!form.browser) throw new Refusal("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so no proof can be taken.");
  const { runbook, applyUrl } = target(c.db, task, form);
  return {
    browser: form.browser,
    runbook,
    applyUrl,
    folder: resolve(form.proofDir, "core", task.runId, task.jobId),
    jobId: task.jobId,
    company: ledgerJob(c.db, task.jobId).company,
    submitted: new Date(submitClickedAt),
    now: new Date(c.at),
    mail: form.mail,
    addresses: form.mail ? form.addresses() : [],
    read: readMails(c.db),
  };
}

/** The employer's confirmation mail since Submit, for a page that is not the system's confirmation. */
async function mailProof(p: Proving): Promise<Mail | null> {
  if (!p.mail?.source || p.addresses.length === 0) return null;
  const senders = p.mail.senders[p.runbook.system] ?? p.runbook.mailFrom ?? [];
  try {
    return await confirmationMail(p.mail.source, { company: p.company, applyUrl: p.applyUrl, senders }, { addresses: p.addresses, since: p.submitted, until: p.now, skip: (id) => p.read.has(id) });
  } catch (error) {
    throw new Refusal(`The mailbox could not be read for a confirmation mail: ${errorMessage(error)}`);
  }
}

/** Takes the proof through the agent's own browser session, since a model cannot reproduce a page or a screenshot byte for byte. */
async function takeProof(p: Proving): Promise<Proof> {
  try {
    const page = await capturePage(p.browser);
    const host = URL.canParse(page.url) ? new URL(page.url).host.toLowerCase() : "";
    if (!belongs(p, p.runbook, host)) throw new Refusal(`The page open in the browser (${host || page.url}) is not on job ${p.jobId}'s site; proof is taken only there.`);
    const success = isSuccess(p.runbook, page.url, page.html);
    const shown = success.success ? success.by : null;
    const mail = shown === null ? await mailProof(p) : null;
    if (shown === null && !mail) {
      throw new Refusal(`${page.url} is not ${p.runbook.system}'s confirmation (${describeSuccess(p.runbook)}), and no confirmation mail from the employer has arrived since Submit. Mail can take a few minutes: wait about two and call record_submission again, for up to ten minutes. If the submission did not go through, or no mail comes, report the task needs_you with what the page shows.`);
    }
    const shot = await p.browser.callTool("browser_take_screenshot", { type: "png", fullPage: true }, { redact: false });
    if (shot.isError || !shot.images[0]) throw new Refusal("The browser gave no screenshot of the page.");
    const png = decodePng(shot.images[0]);
    mkdirSync(p.folder, { recursive: true });
    const screenshot = join(p.folder, "final.png");
    const html = join(p.folder, "confirmation.html");
    writeFileSync(screenshot, png);
    writeFileSync(html, page.html);
    return { by: shown ?? "mail", url: page.url, screenshot, page: html, mail: mail && { id: mail.id, from: mail.from, receivedAt: mail.receivedAt } };
  } catch (error) {
    if (error instanceof ApplyingError) throw new Refusal(error.message);
    throw error;
  }
}

/** A sent application is written to the tracker with the move; a dry run's ends where it started. */
function finish(c: Change, task: Task): { produced: Record<string, unknown>; back?: string } {
  const attempt = attemptOf(c.db, task.jobId);
  if (attempt.dryRun === task.runId) return { produced: {}, back: "dry run: stopped before Submit" };
  if (!attempt.proof) throw new Refusal(`Job ${task.jobId} is not applied yet: ${attempt.submitClickedAt ? "record_submission has recorded no proof" : "ready_to_submit has not cleared it"}.`);
  trackSent(c.db, task.jobId, attempt.proof);
  return { produced: { system: staged(c.db, task.jobId).system, submitClickedAt: attempt.submitClickedAt, proof: attempt.proof, answers: attempt.answers } };
}

const question = z.strictObject({ question: z.string().min(1), required: z.boolean() });

export const apply: AgentStage<Form> = {
  kind: "apply",
  takes: ["staged", "applying"],
  reaches: "applied",
  claimedAs: "applying",
  exclusive: true,
  how: "Apply it in the browser by its runbook: open_board_page before every page you open on a job board, count_step for every page, resolve_questions for screening questions, record_form_value for every value written, ready_to_submit right before the one click on Submit, then record_submission on the confirmation page. A company portal's sign-up or sign-in is yours (get_account, fill_password, account_outcome, get_verification). A closed posting is reported closed, and anything only the user can do (a CAPTCHA, a job board's login, a question nothing answers) needs_you.",
  handed,
  read: formPlaces,
  handOut,
  finish,
  idle: (db, runId, jobId) => attemptOf(db, jobId).dryRun === runId,
  mustAsk: (db, jobId) => {
    const at = attemptOf(db, jobId).submitClickedAt;
    return at ? `Submit was clicked at ${at}: check whether the application went through` : null;
  },
  commands: (kit) => [
    ...accountCommands(kit, (change, task, form) => {
      const { runbook, applyUrl } = target(change.db, task, form);
      return { accounts: form.accounts, job: { runbook, belongs: (host) => belongs({ applyUrl }, runbook, host) } };
    }),
    kit.quick(
      {
        name: "count_step",
        title: "Count a page",
        description: "Count one page of the application. stop true means the runbook's step cap is exceeded: report the task needs_you.",
        input: { url: z.string().min(1) },
        output: z.strictObject({ steps: z.number().int(), stepCap: z.number().int(), stop: z.boolean() }),
      },
      (change, task, input, form) => countStep(change, task, form, input.url),
    ),
    kit.quick(
      {
        name: "resolve_questions",
        title: "Answer screening questions",
        description: "Look up every screening question the form shows in the answer bank. Those it has no wording for come back in write, with the bank: answer them from the user's facts, and report needs_you only when a required one has nothing behind it. A required diversity question the bank lacks is the user's: needs_you.",
        input: { questions: z.array(question).min(1) },
        output: z.strictObject({
          answers: z.array(z.strictObject({ question: z.string(), required: z.boolean(), status: z.string(), answer: z.string().nullable(), source: z.string().nullable() })),
          write: z.array(z.string()),
          bank: z.array(z.strictObject({ id: z.string(), questions: z.array(z.string()), answer: z.string() })),
        }),
      },
      (change, task, input, form) => {
        const bank = refusing(() => loadAnswers(form.paths.answersPath));
        const answers = input.questions.map(({ question, required }) => {
          const found = lookupAnswer(bank, question, required);
          return { question, required, status: found.status, answer: found.answer, source: found.source };
        });
        const lacking = answers.filter((a) => a.required && a.status === "unknown").map((a) => a.question);
        const attempt = current(change.db, task);
        keepAttempt(change.db, task.jobId, { ...attempt, unanswered: [...new Set([...attempt.unanswered, ...lacking])] });
        const write = answers.filter((a) => a.status === "unknown" && !isDiversityQuestion(a.question)).map((a) => a.question);
        return { answers, write, bank: write.length === 0 ? [] : bank.map(({ id, questions, answer }) => ({ id, questions, answer })) };
      },
    ),
    kit.quick(
      {
        name: "record_form_value",
        title: "Record a form value",
        description: "Record every value you write into the form, with its source: answers (field is the question), profile (give profile_field), rule (an optional diversity question), story or document (give ref and confidence), written (your own answer to a question the bank lacks; give ref and confidence). A diversity question is only ever answers or rule.",
        input: {
          field: z.string().trim().min(1),
          value: z.string().min(1),
          required: z.boolean(),
          source: z.enum(VALUE_SOURCES),
          profile_field: z.enum(PERSONAL_FIELDS).optional(),
          lang: z.enum(FORM_LANGS).optional(),
          role_type: z.enum(ROLE_TYPES).optional(),
          ref: z.string().min(1).optional(),
          confidence: z.number().min(0).max(1).optional(),
        },
        output: answerShape,
      },
      (change, task, { profile_field, role_type, ...input }, form) => recordValue(change, task, form, { ...input, profileField: profile_field, roleType: role_type }),
    ),
    kit.slow(
      {
        name: "ready_to_submit",
        title: "Clear to submit",
        description: "Call right before Submit. submit true: click the real Submit button now, once. false: a dry run; do not click, report the task done. On Easy Apply call it on the review step, which must show the job's own CV. An application on a job board counts against its cap and pacing here.",
        input: {},
        output: z.strictObject({ submit: z.boolean(), dryRun: z.boolean(), submitClickedAt: z.string().nullable() }),
      },
      {
        start: (change, task, form) => startReview(change, task, form),
        work: review,
        record: (change, task, form) => clearToSubmit(change, task, form),
      },
    ),
    kit.quick(
      {
        name: "report_board_block",
        title: "A job board blocked you",
        description: "For a CAPTCHA, security check, login prompt or unusual-activity notice on a job board while applying there: the board is left alone for 24 hours and the job goes to the user. Never solve it. The task is over.",
        input: { block: z.enum(WARNING_KINDS), detail: z.string().trim().min(1).max(500) },
        output: z.strictObject({ site: z.string() }),
      },
      (change, task, input, form) => {
        const site = routeOf(change.db, task.jobId)?.site;
        if (!site) throw new Refusal(`Job ${task.jobId} is not applied to on a job board; report the task needs_you.`);
        stopBoard(form.boards, change.at, site, input.block, input.detail);
        park({ ...change, reason: `${site} blocked the application: ${input.detail}` }, task.jobId, "needs_you", `${site} blocked the application: ${input.detail}`);
        return { site };
      },
    ),
    kit.slow(
      {
        name: "record_submission",
        title: "Record the submission",
        description: "On the page shown after Submit: the pipeline reads it and takes the proof when it is the system's confirmation. Then report the task done.",
        input: {},
        output: proofShape,
      },
      {
        start: (change, task, form) => startProof(change, task, form),
        work: takeProof,
        record: (change, task, proof) => {
          keepAttempt(change.db, task.jobId, { ...attemptOf(change.db, task.jobId), proof });
          if (proof.mail) keepConfirmation(change.db, task.jobId, proof.mail);
          return proof;
        },
      },
    ),
  ],
};
