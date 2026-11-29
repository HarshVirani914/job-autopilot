// The two state changes of an application that also write the tracker: a job becomes submitted
// (with its proof) or needs-you (with its flag and saved progress). The tracker write is private
// here, so it cannot be called apart from the move it belongs to and drift from the job's state.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { writeApplication, type AutopilotStatus } from "../tracker/tracker.ts";
import { StateError, type Application, type RunStore } from "../pipeline/store.ts";
import type { ApplyingDeps, FlagKind } from "./apply.ts";
import { ApplyingError, type SuccessBy } from "./runbook.ts";

/** Who records the submission, and for which job. */
export interface SubmissionInput {
  agent: string;
  jobId: string;
}

/** What a recorded submission returns: how success was recognised, the proof files and the tracker write. */
export interface SubmissionResult {
  state: "submitted";
  by: SuccessBy | "mail";
  proof: { folder: string; screenshot: string; page: string };
  tracker: { status: "written" | "dry-run" | "failed"; error: string | null };
}

/** What the agent reports when it flags a job. */
export interface FlagInput {
  kind: FlagKind;
  detail: string;
  url: string | null;
  /** A PNG screenshot of the blocking page, base64. */
  screenshot: string | null;
  questions?: string[];
  /** The employer's own careers page searched for the job, for a Bundesagentur posting the agent could not get past. */
  searched?: string | null;
}

/** The application `agent` holds for `jobId`; refused otherwise. */
export function held(store: RunStore, agent: string, jobId: string): Application {
  const app = store.applications.application(jobId);
  const run = store.lookup.runningIn("applying");
  if (!app) throw new StateError(`Job ${jobId} was not handed out for applying in run ${run.id}; ask next_application for one.`);
  if (app.agent !== agent) throw new StateError(`Job ${jobId} is held by agent ${app.agent}, not ${agent}.`);
  const state = store.jobs.jobState(jobId);
  if (state !== "applying") throw new StateError(`Job ${jobId} is ${state ?? "gone"}, no longer applying.`);
  return app;
}

/** The proof folder for a job in a run, created if missing. */
export function proofFolder(deps: ApplyingDeps, runId: string, jobId: string): string {
  const folder = resolve(deps.applying.proofDir, runId, jobId);
  mkdirSync(folder, { recursive: true });
  return folder;
}

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decodes a base64 PNG (a data URL is fine); throws ApplyingError when it is not a PNG. */
export function decodePng(base64: string): Buffer {
  const data = Buffer.from(base64.replace(/^data:image\/png;base64,/, ""), "base64");
  if (data.length < PNG_MAGIC.length || !data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)) {
    throw new ApplyingError("The screenshot is not a base64 PNG.");
  }
  return data;
}

/** Writes the proof files, moves the job to submitted and writes the tracker row. A tracker failure is reported in the result, never undoes the move. */
export function markSubmitted(
  store: RunStore,
  deps: ApplyingDeps,
  input: SubmissionInput,
  runId: string,
  page: { url: string; html: string },
  png: Buffer,
  by: SuccessBy | "mail",
  mail: { id: string; from: string; receivedAt: string; subject: string } | null = null,
): SubmissionResult {
  const folder = proofFolder(deps, runId, input.jobId);
  const screenshot = join(folder, "final.png");
  const html = join(folder, "confirmation.html");
  writeFileSync(screenshot, png);
  writeFileSync(html, page.html);

  const done = store.transaction(() => {
    held(store, input.agent, input.jobId);
    const submittedAt = deps.now().toISOString();
    store.applications.setSubmission(input.jobId, { url: page.url, by, folder, screenshot, page: html, at: submittedAt, ...(mail ? { mail } : {}) });
    store.jobs.moveJob(input.jobId, "submitted");
    return true;
  });
  if (!done) throw new StateError(`Job ${input.jobId} could not be recorded.`);
  // After the move: a submitted job stays submitted even when the tracker cannot be written.
  // A page recognised by its wording alone is worth a look; the employer's mail confirms it later.
  const how = by === "page-text" ? "confirmation page wording, the employer's mail not yet in; " : "";
  const tracker = trackerWrite(store, deps, input.jobId, "Submitted", `Submitted by autopilot (${how}proof: ${folder})`);
  deps.onSubmitted?.(runId, input.jobId);
  return { state: "submitted", by, proof: { folder, screenshot, page: html }, tracker };
}

/**
 * The one transition to needs-you: the job moves with its reason, the flag and the saved progress are stored,
 * the tracker row is written as NeedsYou and the notification goes out. flagJob (the agent's tool) checks the
 * agent's right to flag first and then comes here; the landing and route steps come here directly.
 */
export function markNeedsYou(store: RunStore, deps: ApplyingDeps, jobId: string, flag: FlagInput): Application {
  const run = store.lookup.runningIn("applying");
  const before = store.applications.application(jobId);
  let screenshot: string | null = null;
  if (flag.screenshot !== null) {
    screenshot = join(proofFolder(deps, run.id, jobId), `flag-${(before?.attempts ?? 1).toString()}.png`);
    writeFileSync(screenshot, decodePng(flag.screenshot));
  }
  const reason = `${flag.kind}: ${flag.detail}`;
  store.jobs.moveJob(jobId, "needs-you", reason);
  store.applications.setHandoff(jobId, null);
  store.applications.setFlag(jobId, {
    kind: flag.kind,
    detail: flag.detail,
    questions: flag.questions ?? [],
    // The saved progress: where the agent stopped, the pages it went through and the form
    // values recorded so far (get_application lists them).
    url: flag.url,
    steps: before?.steps.length ?? 0,
    formValues: store.drafts.formValues(jobId).length,
    submitClickedAt: before?.submitClickedAt ?? null,
    screenshot,
    at: deps.now().toISOString(),
  });
  trackerWrite(store, deps, jobId, "NeedsYou", `Needs the user (autopilot): ${reason}`);
  const job = store.jobs.inRun(run.id).find((j) => j.id === jobId);
  deps.needsYou?.({ jobId, title: job?.title ?? null, company: job?.company ?? null, reason, url: flag.url, kind: "flagged" });
  return store.applications.application(jobId) as Application;
}

function trackerWrite(store: RunStore, deps: ApplyingDeps, jobId: string, status: AutopilotStatus, note: string): SubmissionResult["tracker"] {
  const run = store.lookup.runningIn("applying");
  let tracker: SubmissionResult["tracker"];
  const draft = store.drafts.draft(jobId);
  const warnings = store.applications.application(jobId)?.documentWarnings ?? [];
  if (warnings.length > 0) note = `${note} [${warnings.join(" ")}]`;
  if (run.dryRun) {
    tracker = { status: "dry-run", error: null };
  } else if (!draft) {
    tracker = { status: "failed", error: "no draft recorded for the job" };
  } else {
    const fm = draft.frontMatter ?? {};
    const error = writeApplication(
      deps.staging.dataDir,
      {
        company: String(fm["company"] ?? ""),
        role: String(fm["role"] ?? ""),
        folder: `applications/${draft.app}`,
        url: typeof fm["url"] === "string" ? fm["url"] : null,
        verdict: typeof draft.fit?.["verdict"] === "string" ? draft.fit["verdict"] : null,
        note,
      },
      status,
    );
    tracker = error ? { status: "failed", error } : { status: "written", error: null };
  }
  store.applications.setApplicationTracker(jobId, { ...tracker, wrote: status });
  return tracker;
}
