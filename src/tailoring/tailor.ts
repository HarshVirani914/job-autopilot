// Tailoring (spec, "Pipeline MCP server"): hand each selected job to one agent, write
// its job_posting.md with the intake answers defaulted, run the CV commands (src/cv)
// for it, record its fit rows and provisional proposals, and close the draft as
// drafted or failed.

import { dataPaths } from "../config/data-dir.ts";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { loadLogistics } from "../discovery/logistics.ts";
import { loadSkills } from "../discovery/scoring.ts";
import { StateError, type Draft, type Job, type RunStore } from "../pipeline/store.ts";
import type { Posting } from "../discovery/posting.ts";
import { folderName, frontMatterFor, writeJobPosting, type ParsedPosting } from "./application.ts";
import { CV_SCRIPT, runCv, type CvCommand, type CvResult } from "./cv.ts";
import { recordFit, type FitRecord, type Judgement, type Verdict } from "./fit.ts";
import { intakeFor, type Intake } from "./intake.ts";
import { appendItem, classify, loadLibrary, validate, type Classification, type ProposedItem } from "./provisional.ts";

export interface TailoringConfig {
  /** The user data directory: library/ and applications/. */
  dataDir: string;
  /** The user's profile, read for the start-date rule and their skills. */
  profilePath: string;
  /** The Node binary that runs the CV commands. */
  node: string;
  /** The CV program (src/cv/main.ts; AUTOPILOT_CV_SCRIPT points tests at a fake). */
  cvScript: string;
  /** How long one cv command may run (build starts a browser). */
  timeoutMs: number;
}

export const defaultTailoringConfig: Omit<TailoringConfig, "profilePath"> = {
  dataDir: dataPaths({}).dataDir,
  node: process.execPath,
  cvScript: CV_SCRIPT,
  timeoutMs: 300_000,
};

export interface HandedJob {
  id: string;
  title: string | null;
  company: string | null;
  location: string | null;
  postedAt: string | null;
  applyUrl: string | null;
  score: number | null;
  description: string;
  /** The application folder, relative to the user data directory. */
  folder: string;
  /** The intake answers known before the posting is read; cv_lang follows posting_language. */
  sendDate: string;
  startDate: string;
}

export function nextJob(store: RunStore, config: TailoringConfig, agent: string): { job: HandedJob | null; resumed: boolean } {
  const applications = join(config.dataDir, "applications");
  const claim = store.claims.claimJob(agent, (job, taken) => {
    const posting = store.postings.posting(job.id);
    const name = folderName(posting?.company ?? job.company ?? "Company", posting?.title ?? job.title ?? "Role", applications, taken);
    mkdirSync(join(applications, name), { recursive: true });
    return name;
  });
  if (!claim) return { job: null, resumed: false };
  return { job: handed(store, config, claim.job, claim.draft), resumed: claim.resumed };
}

/**
 * A job's posting as it is tailored: with the employer's own job description in place of
 * the board's when selection read a longer one on the way to the application page (#108).
 */
export function postingOf(store: RunStore, jobId: string): Posting | undefined {
  const posting = store.postings.posting(jobId);
  const own = store.applications.route(jobId)?.description;
  if (!posting || !own || own.trim().length <= posting.description.trim().length) return posting;
  return { ...posting, description: own };
}

function handed(store: RunStore, config: TailoringConfig, job: Job, draft: Draft): HandedJob {
  const posting = postingOf(store, job.id);
  const intake = intakeFor({
    runStartedAt: runStartedAt(store),
    logistics: loadLogistics(config.profilePath),
    postingLanguage: "en",
    coverLetter: true,
    contact: null,
  });
  return {
    id: job.id,
    title: job.title,
    company: job.company,
    location: job.location,
    postedAt: job.postedAt,
    applyUrl: posting?.applyUrl ?? null,
    score: job.score,
    description: posting?.description ?? "",
    folder: join("applications", draft.app),
    sendDate: intake.sendDate,
    startDate: intake.startDate,
  };
}

export function recordJobPosting(
  store: RunStore,
  config: TailoringConfig,
  input: { agent: string; jobId: string; posting: ParsedPosting; coverLetter: boolean },
): { path: string; frontMatter: Record<string, unknown>; intake: Intake } {
  const { job, draft } = store.claims.heldDraft(input.jobId, input.agent);
  const posting = postingOf(store, job.id);
  if (!posting) throw new StateError(`Job ${job.id} has no stored posting.`);
  const intake = intakeFor({
    runStartedAt: runStartedAt(store),
    logistics: loadLogistics(config.profilePath),
    postingLanguage: input.posting.posting_language,
    coverLetter: input.coverLetter,
    contact: input.posting.contact,
  });
  const frontMatter = frontMatterFor(posting, input.posting, intake);
  writeJobPosting(join(config.dataDir, "applications", draft.app), frontMatter, posting);
  store.drafts.setDraftPosting(job.id, frontMatter, intake);
  return { path: join("applications", draft.app, "job_posting.md"), frontMatter, intake };
}

export async function runCommand(
  store: RunStore,
  config: TailoringConfig,
  input: { agent: string; jobId: string; command: CvCommand },
): Promise<CvResult> {
  const { draft } = store.claims.heldDraft(input.jobId, input.agent);
  if (!draft.frontMatter) throw new StateError(`Record the job posting of job ${input.jobId} first (record_job_posting).`);
  const result = await runCv(config, input.command, draft.app);
  // The run may have been stopped while the script ran; the result is still recorded.
  store.drafts.addCvRun(input.jobId, input.command, result.exitCode, result);
  return result;
}

/** The commands build_application runs, in order, after record_fit. */
export const BUILD_CHAIN = ["select", "check-truth", "build", "ats-check"] as const satisfies readonly CvCommand[];

/** One command of the chain: its output only when it failed, so a passing chain stays short. */
export interface ChainStep {
  command: CvCommand;
  exitCode: number;
  ok: boolean;
  /** What the command printed; empty when it passed. */
  output: string;
}

export interface ChainResult {
  ok: boolean;
  /** The command that failed, or null when all passed. */
  failed: CvCommand | null;
  steps: ChainStep[];
  /** check-truth's report, when it ran. */
  truth: CvResult["truth"];
  /** The files this chain wrote in the application folder. */
  written: string[];
}

/**
 * Runs select, check-truth, build and ats-check on the job's folder, in order, stopping at
 * the first that fails: one call instead of four, with the output of the failed command
 * only. Each command is still its own process and recorded like run_cv.
 */
export async function buildApplication(store: RunStore, config: TailoringConfig, input: { agent: string; jobId: string }): Promise<ChainResult> {
  const steps: ChainStep[] = [];
  const written = new Set<string>();
  let truth: CvResult["truth"] = null;
  for (const command of BUILD_CHAIN) {
    const r = await runCommand(store, config, { agent: input.agent, jobId: input.jobId, command });
    for (const f of r.files) if (f.written) written.add(f.path);
    if (command === "check-truth") truth = r.truth;
    steps.push({ command, exitCode: r.exitCode, ok: r.ok, output: r.ok ? "" : [r.stdout, r.stderr].filter((s) => s.trim()).join("\n").trim() });
    if (!r.ok) return { ok: false, failed: command, steps, truth, written: [...written].sort() };
  }
  return { ok: true, failed: null, steps, truth, written: [...written].sort() };
}

export function recordFitRows(
  store: RunStore,
  config: TailoringConfig,
  input: { agent: string; jobId: string; judgements: Judgement[]; verdict: Verdict; reason: string; fixFirst: string | null },
): FitRecord {
  const { draft } = store.claims.heldDraft(input.jobId, input.agent);
  const fit = draft.commands.find((c) => c.command === "fit");
  if (!fit || fit.exitCode !== 0) throw new StateError(`Run fit for job ${input.jobId} until it passes before recording fit rows.`);
  const record = recordFit(join(config.dataDir, "applications", draft.app, "fit.md"), input);
  store.drafts.setDraftFit(input.jobId, record);
  return record;
}

export function proposeItem(
  store: RunStore,
  config: TailoringConfig,
  input: { agent: string; jobId: string; item: ProposedItem; critical: boolean; today: string },
): Classification & { id: string; forApp: string; file: string } {
  const { job, draft } = store.claims.heldDraft(input.jobId, input.agent);
  const libraryDir = join(config.dataDir, "library");
  // The store's write lock keeps two agents from writing provisional.yml at once.
  return store.transaction(() => {
    const library = loadLibrary(libraryDir);
    validate(input.item, library);
    const c = classify(input.item, {
      library,
      skills: loadSkills(config.profilePath),
      company: store.postings.posting(job.id)?.company ?? job.company ?? "",
      agentCritical: input.critical,
    });
    appendItem(join(libraryDir, "provisional.yml"), input.item, { forApp: draft.app, critical: c.critical, proposed: input.today });
    store.drafts.addProposal(job.id, { id: input.item.id, kind: input.item.kind, critical: c.critical, reasons: c.reasons });
    return { id: input.item.id, forApp: draft.app, file: join("library", "provisional.yml"), ...c };
  });
}

/** The commands a drafted job must have passed, each after the ones it depends on. */
const AFTER: Record<CvCommand, CvCommand[]> = {
  fit: [],
  select: [],
  "check-truth": ["select"],
  build: ["select"],
  "ats-check": ["build"],
};

export function finishDraft(
  store: RunStore,
  input: { agent: string; jobId: string; outcome: "drafted" | "failed"; reason: string | null },
): Job {
  const { draft } = store.claims.heldDraft(input.jobId, input.agent);
  if (input.outcome === "failed") {
    if (!input.reason) throw new StateError("A failed draft needs a reason.");
    return store.jobs.moveJob(input.jobId, "failed", input.reason);
  }
  const problems: string[] = [];
  if (!draft.frontMatter) problems.push("the job posting is not recorded");
  if (!draft.fit) problems.push("the fit rows and verdict are not recorded");
  const latest = new Map(draft.commands.map((c) => [c.command as CvCommand, c]));
  for (const [command, deps] of Object.entries(AFTER) as [CvCommand, CvCommand[]][]) {
    const run = latest.get(command);
    if (!run) problems.push(`${command} has not run`);
    else if (run.exitCode !== 0) problems.push(`${command} failed (exit ${run.exitCode})`);
    else {
      for (const dep of deps) {
        const before = latest.get(dep);
        if (before && before.seq > run.seq) problems.push(`${command} has not run since the last ${dep}`);
      }
    }
  }
  if (problems.length > 0) {
    throw new StateError(`Job ${input.jobId} is not drafted yet: ${problems.join("; ")}. Fix it, or finish the draft as failed with the reason.`);
  }
  return store.jobs.moveJob(input.jobId, "drafted", input.reason);
}

function runStartedAt(store: RunStore): string {
  const run = store.latestRun();
  if (!run) throw new StateError("No run is open; start one first.");
  return run.startedAt;
}

export interface AddedLetter {
  /** false when a cv command failed or the letter needs text the user has not approved: flag the job with `reasons`. */
  ok: boolean;
  reasons: string[];
  /** The command runs, in order, with their exit codes. */
  commands: { command: CvCommand; exitCode: number; stderr: string }[];
}

/**
 * The applying agent found that the job's form wants a cover letter although tailoring
 * recorded none (the posting said none was needed). For the job the agent applies to, the
 * front matter is set to cover_letter true and select, check-truth, build and ats-check
 * run again: the letter comes from the user's library, as at tailoring. It is used only when
 * the checks pass and it needs no critical text the user has not approved (the gate's rule);
 * otherwise `ok` is false with the reasons.
 */
export async function addCoverLetter(
  store: RunStore,
  config: TailoringConfig,
  input: { jobId: string; draft: Draft },
  gateReasons: (draft: Draft) => string[],
): Promise<AddedLetter> {
  const { jobId, draft } = input;
  const fm = draft.frontMatter;
  if (!fm) throw new StateError(`Job ${jobId} has no recorded job posting.`);
  if (fm["cover_letter"] !== false) throw new StateError(`Job ${jobId} already has a cover letter; upload the staged one.`);
  const posting = postingOf(store, jobId);
  if (!posting) throw new StateError(`Job ${jobId} has no stored posting.`);
  const frontMatter = { ...fm, cover_letter: true };
  writeJobPosting(join(config.dataDir, "applications", draft.app), frontMatter, posting);
  store.drafts.setDraftPosting(jobId, frontMatter, draft.intake ?? {});
  const commands: AddedLetter["commands"] = [];
  for (const command of ["select", "check-truth", "build", "ats-check"] as const) {
    const result = await runCv(config, command, draft.app);
    store.drafts.addCvRun(jobId, command, result.exitCode, result);
    commands.push({ command, exitCode: result.exitCode, stderr: result.stderr });
    if (result.exitCode !== 0) return { ok: false, reasons: [`${command} failed: ${result.stderr || result.stdout}`], commands };
  }
  const after = store.drafts.draft(jobId);
  const reasons = after ? gateReasons(after).filter((r) => r.startsWith("critical new text") || r.includes("check did not pass")) : ["no draft recorded"];
  return { ok: reasons.length === 0, reasons, commands };
}
