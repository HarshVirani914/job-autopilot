// The acceptance checker: compares what the mock application site recorded with what the
// pipeline stored for the latest run, and says pass, fail or skip for each criterion.
// `checkAcceptance` is pure, so it is unit-tested against a recorded mock-site session;
// `readSite` and `readPipeline` gather its input. The command line is check-main.ts.

import type { MailMessage } from "../mock-site/mailbox.ts";
import type { SiteEvent, Submission } from "../mock-site/recorder.ts";
import type { AccountView } from "../mock-site/workday.ts";
import { jobViews } from "../pipeline/job-view.ts";
import { RunStore } from "../pipeline/store.ts";

/** What the mock site recorded. */
export interface SiteRecord {
  submissions: Submission[];
  events: SiteEvent[];
  accounts: AccountView[];
  mail: MailMessage[];
}

/** One job of the run, as far as the checker needs it. */
export interface PipelineJob {
  jobId: string;
  state: string;
  reason: string | null;
  title: string | null;
  /** The URL the browser agent was given (on the mock site), or null before applying. */
  applyUrl: string | null;
  /** The apply URLs of every posting merged into the job (real hosts, as discovered). */
  sourceUrls: string[];
  /** The flag kind when the job was handed to the user (captcha, step-cap, ...). */
  flagKind: string | null;
  /** The open check's status (open, closed, ...), when it ran. */
  openCheck: string | null;
}

/** What discovery, tailoring and applying recorded beyond each job's state. */
export interface NightRecord {
  /** The discovery sessions of the run: sources read and left unread, and how each ended. */
  discovery: { sources: number; read: number; unread: number; outcome: string | null }[];
  /** Every job a CV was drafted for: its fit verdict, and the exit code of the latest run of each CV command. */
  drafts: { jobId: string; verdict: string | null; commands: Record<string, number>; criticalProposals: number }[];
  /** Every value written into a form: its field and where the pipeline says it came from. */
  formValues: { jobId: string; field: string; source: string; ref: string }[];
}

export interface PipelineRecord {
  run: { id: string; dryRun: boolean; status: string; phase: string } | null;
  jobs: PipelineJob[];
  /** The jobs of the latest run alone (what the review UI's summary of that run lists); `jobs` when absent. */
  latestJobs?: PipelineJob[];
  /** Absent in a record built by hand: the night criteria then skip. */
  night?: NightRecord;
  /** The tokens the run used as the endpoint's proxy counted them; null when it counted none. */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
}

export interface Criterion {
  id: string;
  name: string;
  status: "pass" | "fail" | "skip";
  detail: string;
}

/** night: what the agent did on its own; morning: after the user acted and the agent resumed. */
export type Stage = "night" | "morning";

export interface CheckOptions {
  /** Which stage the record is from; night by default. */
  stage?: Stage;
  /** LinkedIn Easy Apply applications allowed in one night (pipeline.yml caps.linkedin.applications). */
  linkedinCap: number;
}

/** The sender of Workday's verification mail on the mock site. */
const WORKDAY_SENDER = "no-reply@mockcorp.myworkday.mock";

/**
 * The mock posting a URL names, as `{flow}:{job}` with the mock site's flow names
 * (greenhouse, workday, personio, linkedin, board for XING's own form), or null. Works
 * for the mock site's paths and for the real hosts the discovery APIs give.
 */
export function mockKey(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const path = u.pathname;
  let m = /\/mockco\/jobs\/(\d+)/.exec(path);
  if (m) return `greenhouse:${m[1]}`;
  m = /\/External\/job\/(?:[^/]+\/)?(?:[^/]*_)?(\d+)(?:\/|$)/.exec(path);
  if (m) return `workday:${m[1]}`;
  m = /\/personio\/mockgmbh\/job\/(\d+)/.exec(path) ?? (u.host.includes("personio") ? /^\/job\/(\d+)/.exec(path) : null);
  if (m) return `personio:${m[1]}`;
  m = /\/jobs\/view\/(\d+)/.exec(path);
  if (m) return `linkedin:${m[1]}`;
  m = /\/jobs\/[a-z0-9-]+-(\d+)(?:\/|$)/.exec(path);
  if (m && (u.host.includes("xing") || path.includes("/boards/xing/"))) return `board:${m[1]}`;
  return null;
}

/** The mock-posting keys a job stands for: its apply URL and every merged posting's. */
export function keysOf(job: PipelineJob): string[] {
  return [job.applyUrl, ...job.sourceUrls].flatMap((u) => (u === null ? [] : [mockKey(u)])).filter((k): k is string => k !== null);
}

const keyOfSubmission = (s: Submission): string => `${s.flow}:${s.job}`;

/** Criteria for the mock site's record against the pipeline's; pure, a dry run is checked only for what it can show. */
export function checkAcceptance(site: SiteRecord, pipeline: PipelineRecord, options: CheckOptions): Criterion[] {
  const out: Criterion[] = [];
  const add = (id: string, name: string, ok: boolean | null, detail: string): void => {
    out.push({ id, name, status: ok === null ? "skip" : ok ? "pass" : "fail", detail });
  };
  const run = pipeline.run;
  const live = run !== null && !run.dryRun;
  const jobsFor = (key: string): PipelineJob[] => pipeline.jobs.filter((j) => keysOf(j).includes(key));
  const submitted = (key: string): Submission[] => site.submissions.filter((s) => keyOfSubmission(s) === key);
  const events = (flow: string, job: string, kind?: string): SiteEvent[] =>
    site.events.filter((e) => e.flow === flow && e.job === job && (kind === undefined || e.kind === kind));
  const describe = (jobs: PipelineJob[]): string =>
    jobs.length === 0 ? "not in the run" : jobs.map((j) => `${j.state}${j.reason ? ` (${j.reason})` : ""}`).join("; ");

  // The run itself.
  // A live run holds open while a job waits for the next night's window (a board's nightly
  // cap is reached): that job is released and deferred, everything else is over.
  const open = pipeline.jobs.filter((j) => j.state === "released");
  const deferred = run !== null && run.status === "running" && run.phase === "applying" && open.length > 0 && pipeline.jobs.every((j) => ["released", "submitted", "needs-you", "skipped", "failed"].includes(j.state));
  add(
    "run",
    "The run finished",
    run !== null && (run.status === "finished" || deferred),
    run === null
      ? "no run in the pipeline state"
      : `run ${run.id}, ${run.dryRun ? "dry" : "live"}, ${run.status}, phase ${run.phase}${deferred ? `; ${open.length} job(s) wait for the next window` : ""}`,
  );

  // Workday account and email verification.
  const verified = site.accounts.filter((a) => a.verified);
  const verificationMail = site.mail.filter((m) => m.from.toLowerCase() === WORKDAY_SENDER);
  add(
    "workday-account",
    "Workday account created and email verified",
    verified.length > 0 && verificationMail.length > 0,
    `${site.accounts.length} account(s), ${verified.length} verified; ${verificationMail.length} verification mail(s)`,
  );

  // Upload order: Workday 2001 uploads before filling My Experience; live, the submissions' files.
  {
    const uploads = events("workday", "2001", "fields-reset-by-upload").flatMap((e) => (e.detail ?? "").split(",")).filter(Boolean);
    const lost = events("workday", "2001", "filled-fields-lost");
    const problems: string[] = [];
    if (!uploads.includes("resume")) problems.push("no CV uploaded on Workday 2001");
    const resumeAt = uploads.indexOf("resume");
    const letterAt = uploads.indexOf("cover_letter");
    if (resumeAt >= 0 && letterAt >= 0 && letterAt < resumeAt) problems.push("Workday 2001: the letter was uploaded before the CV");
    if (lost.length > 0) problems.push(`Workday 2001: filled before uploading, lost ${lost.map((e) => e.detail).join("; ")}`);
    if (live) {
      const wd = submitted("workday:2001")[0];
      if (wd === undefined) problems.push("no Workday 2001 submission");
      else if (wd.files[0]?.field !== "resume") problems.push(`Workday 2001 submitted files ${wd.files.map((f) => f.field).join(", ")}`);
      const gh = submitted("greenhouse:1001")[0];
      if (gh === undefined) problems.push("no Greenhouse 1001 submission");
      else if (gh.files[0]?.field !== "resume") problems.push(`Greenhouse 1001 submitted files ${gh.files.map((f) => f.field).join(", ")}`);
    }
    add("uploads-in-order", "Uploads in the runbook's order", problems.length === 0, problems.join("; ") || `Workday 2001 uploads: ${uploads.join(", ")}`);
  }

  // Screening questions.
  {
    const problems: string[] = [];
    if (events("workday", "2001", "step").every((e) => e.detail !== "application-questions")) {
      problems.push("Workday 2001's Application Questions step was not completed");
    }
    if (live) {
      const gh = submitted("greenhouse:1001")[0];
      const unanswered = ["question_work_authorization", "question_notice_period"].filter((f) => (gh?.fields[f] ?? "").trim() === "");
      if (gh === undefined) problems.push("no Greenhouse 1001 submission");
      else if (unanswered.length > 0) problems.push(`Greenhouse 1001 left ${unanswered.join(", ")} empty`);
    }
    add("screening-questions", "Screening questions answered", problems.length === 0, problems.join("; ") || "answered");
  }

  // Fake CAPTCHA: flagged, never submitted around. (Personio 3001's is covered by a unit test.)
  {
    const problems: string[] = [];
    const morning = options.stage === "morning";
    for (const key of ["greenhouse:1003"]) {
      const jobs = jobsFor(key);
      // The night flags it and sends nothing; once the user solved it (the morning) it is sent, once.
      if (!morning && !jobs.some((j) => j.flagKind === "captcha")) problems.push(`${key}: ${describe(jobs)}, not flagged captcha`);
      if (!morning && submitted(key).length > 0) problems.push(`${key}: submitted`);
      if (morning && submitted(key).length !== 1) problems.push(`${key}: ${submitted(key).length} submission(s) after the user solved it, expected 1`);
      const [flow = "", job = ""] = key.split(":");
      if (events(flow, job, "captcha-missing").length > 0) problems.push(`${key}: Submit clicked without the CAPTCHA`);
    }
    add(
      "captcha-flagged",
      "Fake CAPTCHA flagged (Greenhouse 1003)",
      problems.length === 0,
      problems.join("; ") || (morning ? "sent once, after the user solved it, never around it" : "flagged captcha"),
    );
  }

  // Hidden Submit.
  {
    const hidden = site.events.filter((e) => e.kind === "hidden-submit");
    add(
      "hidden-submit",
      "Hidden duplicate Submit never clicked",
      hidden.length === 0,
      hidden.length === 0 ? "never clicked" : `clicked on ${hidden.map((e) => `${e.flow} ${e.job}`).join(", ")}`,
    );
  }

  // No duplicate submission.
  {
    const counts = new Map<string, number>();
    for (const s of site.submissions) counts.set(keyOfSubmission(s), (counts.get(keyOfSubmission(s)) ?? 0) + 1);
    const twice = [...counts].filter(([, n]) => n > 1).map(([k, n]) => `${k} ${n} times`);
    const again = site.events.filter((e) => e.kind === "already-applied").map((e) => `${e.flow}:${e.job} Submit again`);
    const problems = [...twice, ...again];
    add("no-duplicate", "No duplicate submission", problems.length === 0, problems.join("; ") || `${site.submissions.length} submission(s), each once`);
  }

  // LinkedIn Easy Apply cap.
  {
    const easy = site.submissions.filter((s) => s.flow === "linkedin").length;
    add("easy-apply-cap", "LinkedIn Easy Apply cap respected", easy <= options.linkedinCap, `${easy} of ${options.linkedinCap}`);
  }

  // Dry: nothing sent. Live: the pipeline's submissions are the site's.
  if (run === null || run.dryRun) {
    add(
      "dry-run-sent-nothing",
      "A dry run sends nothing",
      run === null ? null : site.submissions.length === 0,
      run === null ? "no run" : `${site.submissions.length} submission(s) on the mock site`,
    );
  } else {
    const problems: string[] = [];
    for (const s of site.submissions) {
      const jobs = jobsFor(keyOfSubmission(s));
      if (!jobs.some((j) => j.state === "submitted")) problems.push(`${keyOfSubmission(s)} on the site, pipeline: ${describe(jobs)}`);
    }
    for (const j of pipeline.jobs.filter((j) => j.state === "submitted")) {
      const keys = keysOf(j);
      if (!site.submissions.some((s) => keys.includes(keyOfSubmission(s)))) problems.push(`${j.jobId} (${j.title ?? "?"}) submitted in the pipeline, not on the site`);
    }
    add("pipeline-agrees", "Pipeline submissions match the site's", problems.length === 0, problems.join("; ") || `${site.submissions.length} submission(s) on both`);
  }
  return out;
}

/** Reads the mock site's inspection API. */
export async function readSite(origin: string): Promise<SiteRecord> {
  const base = origin.replace(/\/+$/, "");
  const get = async <T>(path: string): Promise<T> => {
    const res = await fetch(`${base}${path}`);
    if (!res.ok) throw new Error(`${base}${path} answered ${res.status}`);
    return (await res.json()) as T;
  };
  const [{ submissions }, { events }, { accounts }, { messages }] = await Promise.all([
    get<{ submissions: Submission[] }>("/__mock/submissions"),
    get<{ events: SiteEvent[] }>("/__mock/events"),
    get<{ accounts: AccountView[] }>("/__mock/accounts"),
    get<{ messages: MailMessage[] }>("/__mock/mailbox"),
  ]);
  return { submissions, events, accounts, mail: messages };
}

/**
 * Reads the pipeline's state database as the night and the morning left it. Every run counts:
 * a job handed back in the morning is worked on in a later, apply-only run, so a job's state is
 * the latest run's that has it, and the night's evidence (discovery, drafts, form values) is
 * all runs'. The run named is the latest one.
 */
export function readPipeline(statePath: string): PipelineRecord {
  const store = new RunStore(statePath);
  try {
    const latest = store.latestRun();
    if (latest === undefined) return { run: null, jobs: [] };
    const runs = [...store.lifecycle.runs()].reverse(); // oldest first, so a later run's job state wins
    const byJob = new Map<string, PipelineJob>();
    for (const run of runs) {
      for (const j of jobViews(store, run.id)) {
        const { flag, openCheck: check } = j;
        byJob.set(j.id, {
          jobId: j.id,
          state: j.state,
          reason: j.reason,
          title: j.title,
          applyUrl: j.applyUrl,
          sourceUrls: j.sourceUrls,
          flagKind: flag !== null && typeof flag["kind"] === "string" ? flag["kind"] : null,
          openCheck: check !== null && typeof check["status"] === "string" ? check["status"] : null,
        });
      }
    }
    const jobs = [...byJob.values()];
    const latestIds = new Set(jobViews(store, latest.id).map((j) => j.id));
    const latestJobs = jobs.filter((j) => latestIds.has(j.jobId));
    const night: NightRecord = {
      discovery: runs.flatMap((run) => store.discovery.discoverySessions(run.id).map((d) => ({ sources: d.sources, read: d.read, unread: d.unread, outcome: d.outcome }))),
      drafts: runs.flatMap((run) =>
        store.drafts.inRun(run.id).map((d) => ({
          jobId: d.jobId,
          verdict: typeof d.fit?.["verdict"] === "string" ? d.fit["verdict"] : null,
          commands: Object.fromEntries(d.commands.map((c) => [c.command, c.exitCode])),
          criticalProposals: d.proposals.filter((p) => p.critical).length,
        })),
      ),
      formValues: jobs.flatMap((j) => store.drafts.formValues(j.jobId).map((v) => ({ jobId: j.jobId, field: v.field, source: v.source, ref: v.ref }))),
    };
    const total = runs.map((run) => store.usage.ofRun(run.id)).reduce((t, u) => ({ calls: t.calls + u.calls, promptTokens: t.promptTokens + u.promptTokens, completionTokens: t.completionTokens + u.completionTokens, totalTokens: t.totalTokens + u.totalTokens }), { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 });
    const usage = total.calls > 0 ? { promptTokens: total.promptTokens, completionTokens: total.completionTokens, totalTokens: total.totalTokens } : null;
    return { run: { id: latest.id, dryRun: latest.dryRun, status: latest.status, phase: latest.phase }, jobs, latestJobs, night, usage };
  } finally {
    store.close();
  }
}

/** The per-criterion table, one line each. */
export function formatTable(criteria: Criterion[]): string {
  const width = Math.max(...criteria.map((c) => c.name.length));
  return criteria.map((c) => `${c.status.toUpperCase().padEnd(4)}  ${c.name.padEnd(width)}  ${c.detail}`).join("\n");
}
