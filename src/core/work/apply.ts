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

import { loadAnswers, lookupAnswer } from "../../answers/bank.ts";
import { loadApplicationDetails, PERSONAL_FIELDS, personalField, type FormLang, type RoleType } from "../../answers/personal.ts";
import { capturePage, belongs, decodePng, type PageBrowser } from "../../applying/page.ts";
import { ApplyingError, applyOrigins, describeSuccess, GENERIC, isSuccess, loadRunbook, rewrite, type Runbook } from "../../applying/runbook.ts";
import { type DataPaths } from "../../config/data-dir.ts";
import { readStaging } from "../../documents/stage-files.ts";
import { Settings } from "../../settings/store.ts";
import { recordSubmitted } from "../../tracker/tracker.ts";
import { errorMessage } from "../../util/error.ts";
import type { Places } from "../command.ts";
import { userPaths } from "../facts.ts";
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
      accounts: places.accounts
        ? { vault: places.accounts.vault, browser: places.browser ?? null, mail: places.accounts.mail?.source ?? null, mailFrom: places.accounts.mail?.senders ?? {}, addresses: ((a) => () => a)(loadPipelineConfig(settings).accounts) }
        : null,
    };
  } finally {
    settings.close();
  }
}

/** What applying to a job recorded; it outlives a task, so that a clicked Submit is never forgotten. */
interface Attempt {
  /** The task the counted pages belong to; another task counts afresh. */
  task: string;
  steps: string[];
  submitClickedAt: string | null;
  /** The run whose dry run stopped before Submit. */
  dryRun: string | null;
  proof: { by: string; url: string; screenshot: string; page: string } | null;
}

const NONE: Attempt = { task: "", steps: [], submitClickedAt: null, dryRun: null, proof: null };

function attemptOf(db: DatabaseSync, jobId: string): Attempt {
  const row = db.prepare("SELECT attempt FROM core_applications WHERE job = ?").get(Number(jobId.slice(4))) as { attempt: string | null } | undefined;
  return row?.attempt ? (JSON.parse(row.attempt) as Attempt) : NONE;
}

function keep(db: DatabaseSync, jobId: string, attempt: Attempt): void {
  db.prepare("UPDATE core_applications SET attempt = ? WHERE job = ?").run(JSON.stringify(attempt), Number(jobId.slice(4)));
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
});

/** A profile or answer bank that cannot be read is a refusal with its words, not a failure of the service. */
function refusing<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    throw new Refusal(errorMessage(error));
  }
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
  };
}

function countStep(c: Change, task: Task, form: Form, url: string): { steps: number; stepCap: number; stop: boolean } {
  const { runbook } = target(c.db, task, form);
  const attempt = current(c.db, task);
  const steps = [...attempt.steps, url];
  keep(c.db, task.jobId, { ...attempt, steps });
  return { steps: steps.length, stepCap: runbook.stepCap, stop: steps.length > runbook.stepCap };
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
    keep(c.db, task.jobId, { ...attempt, dryRun: task.runId });
    return { submit: false, dryRun: true, submitClickedAt: null };
  }
  // An application made on a board counts against its cap and pacing before the click.
  const site = routeOf(c.db, task.jobId)?.site;
  if (site) useBoard(form.boards, c.at, site, "apply");
  keep(c.db, task.jobId, { ...attempt, submitClickedAt: c.at });
  return { submit: true, dryRun: false, submitClickedAt: c.at };
}

interface Proving {
  browser: PageBrowser;
  runbook: Runbook;
  applyUrl: string;
  folder: string;
  jobId: string;
}

function startProof(c: Change, task: Task, form: Form): Proving {
  if (!attemptOf(c.db, task.jobId).submitClickedAt) throw new Refusal(`Job ${task.jobId} was never cleared to submit; call ready_to_submit before clicking Submit.`);
  if (!form.browser) throw new Refusal("The browser proxy is not configured (AUTOPILOT_BROWSER_UPSTREAM), so no proof can be taken.");
  const { runbook, applyUrl } = target(c.db, task, form);
  return { browser: form.browser, runbook, applyUrl, folder: resolve(form.proofDir, "core", task.runId, task.jobId), jobId: task.jobId };
}

/** Takes the proof through the agent's own browser session, since a model cannot reproduce a page or a screenshot byte for byte. */
async function takeProof(p: Proving): Promise<{ by: string; url: string; screenshot: string; page: string }> {
  try {
    const page = await capturePage(p.browser);
    const host = URL.canParse(page.url) ? new URL(page.url).host.toLowerCase() : "";
    if (!belongs(p, p.runbook, host)) throw new Refusal(`The page open in the browser (${host || page.url}) is not on job ${p.jobId}'s site; proof is taken only there.`);
    const success = isSuccess(p.runbook, page.url, page.html);
    if (!success.success || success.by === null) {
      throw new Refusal(`${page.url} is not ${p.runbook.system}'s confirmation (${describeSuccess(p.runbook)}). If the submission did not go through, report the task needs_you with what the page shows.`);
    }
    const shot = await p.browser.callTool("browser_take_screenshot", { type: "png", fullPage: true }, { redact: false });
    if (shot.isError || !shot.images[0]) throw new Refusal("The browser gave no screenshot of the page.");
    const png = decodePng(shot.images[0]);
    mkdirSync(p.folder, { recursive: true });
    const screenshot = join(p.folder, "final.png");
    const html = join(p.folder, "confirmation.html");
    writeFileSync(screenshot, png);
    writeFileSync(html, page.html);
    return { by: success.by, url: page.url, screenshot, page: html };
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
  const { company, role, url } = ledgerJob(c.db, task.jobId);
  const row = c.db.prepare("SELECT folder, fit FROM core_applications WHERE job = ?").get(Number(task.jobId.slice(4))) as { folder: string; fit: string | null };
  const verdict = row.fit ? ((JSON.parse(row.fit) as { verdict?: string }).verdict ?? null) : null;
  recordSubmitted(c.db, { company, role, url, folder: `applications/${row.folder}`, verdict, note: `Submitted by autopilot; proof: ${attempt.proof.screenshot}` });
  return { produced: { system: staged(c.db, task.jobId).system, submitClickedAt: attempt.submitClickedAt, proof: attempt.proof } };
}

const question = z.strictObject({ question: z.string().min(1), required: z.boolean() });

export const apply: AgentStage<Form> = {
  kind: "apply",
  takes: ["staged", "applying"],
  reaches: "applied",
  claimedAs: "applying",
  exclusive: true,
  how: "Apply it in the browser by its runbook: count_step for every page, resolve_questions for screening questions, ready_to_submit right before the one click on Submit, then record_submission on the confirmation page. A company portal's sign-up or sign-in is yours (get_account, fill_password, account_outcome, get_verification). A closed posting is reported closed, and anything only the user can do (a CAPTCHA, a job board's login, a question nothing answers) needs_you.",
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
        description: "Look up every screening question the form shows in the answer bank. Those it has no wording for come back in write, with the bank: answer them from the user's facts, and report needs_you only when a required one has nothing behind it.",
        input: { questions: z.array(question).min(1) },
        output: z.strictObject({
          answers: z.array(z.strictObject({ question: z.string(), required: z.boolean(), status: z.string(), answer: z.string().nullable(), source: z.string().nullable() })),
          write: z.array(z.string()),
          bank: z.array(z.strictObject({ id: z.string(), questions: z.array(z.string()), answer: z.string() })),
        }),
      },
      (_change, _task, input, form) => {
        const bank = refusing(() => loadAnswers(form.paths.answersPath));
        const answers = input.questions.map(({ question, required }) => {
          const found = lookupAnswer(bank, question, required);
          return { question, required, status: found.status, answer: found.answer, source: found.source };
        });
        const write = answers.filter((a) => a.status === "unknown").map((a) => a.question);
        return { answers, write, bank: write.length === 0 ? [] : bank.map(({ id, questions, answer }) => ({ id, questions, answer })) };
      },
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
        output: z.strictObject({ by: z.string(), url: z.string(), screenshot: z.string(), page: z.string() }),
      },
      {
        start: (change, task, form) => startProof(change, task, form),
        work: takeProof,
        record: (change, task, proof) => keep(change.db, task.jobId, { ...attemptOf(change.db, task.jobId), proof }),
      },
    ),
  ],
};
