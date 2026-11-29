// The run summary (issue #25, spec user story 59): what a night did, submitted with its
// proof, queued for the user with the reasons, flagged, errors, and the tokens and time it
// used. Written as {run id}.md (to read, or to ask the agent about) and {run id}.json (for
// the review UI) at the end of every run: when it finishes and whenever it stops, by
// stop_run, the review UI, `autopilot stop` or the run window.

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { writeFileAtomic } from "../files/atomic.ts";
import type { ModelSnapshot } from "../model-proxy/controller.ts";
import { JOB_STATES, type JobState } from "../pipeline/states.ts";
import { type JobView, jobViews } from "../pipeline/job-view.ts";
import type { Run, RunStore, RunUsage } from "../pipeline/store.ts";

export const defaultSummaryDir = "runs/summaries";

export interface SummaryJob {
  id: string;
  company: string | null;
  title: string | null;
  /** The application folder under applications/, when the job was drafted. */
  folder: string | null;
}

export interface RunSummary {
  run: Run;
  /** When the summary was made. */
  at: string;
  /** Minutes from the start to the end (or to now, for a running run). */
  minutes: number;
  counts: Partial<Record<JobState, number>>;
  submitted: (SummaryJob & { url: string | null; at: string | null; proof: { folder: string | null; screenshot: string | null; page: string | null } })[];
  queued: (SummaryJob & { reason: string | null })[];
  flagged: (SummaryJob & { kind: string | null; detail: string | null; questions: string[]; url: string | null })[];
  errors: (SummaryJob & { error: string })[];
  /** Form values that differ from what their source says: recorded, shown here for the user. */
  mismatches: (SummaryJob & { field: string; value: string; resolved: string | null; source: string; ref: string })[];
  usage: RunUsage;
  modelProxy: { outageSeconds: number | null; lastError: string | null; calls: ModelSnapshot["calls"]; models: ModelSnapshot["models"] } | null;
}

export function buildSummary(store: RunStore, run: Run, now: Date, modelProxy: ModelSnapshot | null = null): RunSummary {
  const jobs = jobViews(store, run.id);
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const describe = (job: JobView | undefined, id: string): SummaryJob => {
    const draft = store.drafts.draftIn(run.id, id);
    const fm = draft?.frontMatter ?? {};
    return {
      id,
      company: (typeof fm["company"] === "string" && fm["company"]) || job?.company || null,
      title: (typeof fm["role"] === "string" && fm["role"]) || job?.title || null,
      folder: draft ? `applications/${draft.app}` : null,
    };
  };
  const counts: Partial<Record<JobState, number>> = {};
  for (const j of jobs) counts[j.state] = (counts[j.state] ?? 0) + 1;

  const summary: RunSummary = {
    run,
    at: now.toISOString(),
    minutes: Math.max(0, Math.round(((run.status === "running" ? now.getTime() : Date.parse(run.updatedAt)) - Date.parse(run.startedAt)) / 60000)),
    counts,
    submitted: [],
    queued: [],
    flagged: [],
    errors: [],
    mismatches: [],
    usage: store.usage.ofRun(run.id),
    modelProxy: modelProxy
      ? { outageSeconds: modelProxy.outage?.forSeconds ?? null, lastError: modelProxy.outage?.lastError ?? null, calls: modelProxy.calls, models: modelProxy.models }
      : null,
  };
  for (const job of jobs) {
    const base = describe(job, job.id);
    if (job.state === "submitted") {
      const s = job.submission ?? {};
      const str = (k: string): string | null => (typeof s[k] === "string" ? (s[k] as string) : null);
      summary.submitted.push({ ...base, url: str("url"), at: str("at"), proof: { folder: str("folder"), screenshot: str("screenshot"), page: str("page") } });
    } else if (job.state === "queued") {
      summary.queued.push({ ...base, reason: job.reason });
    } else if (job.state === "needs-you") {
      const f = job.flag ?? {};
      summary.flagged.push({
        ...base,
        kind: typeof f["kind"] === "string" ? f["kind"] : null,
        detail: typeof f["detail"] === "string" ? f["detail"] : job.reason,
        questions: Array.isArray(f["questions"]) ? (f["questions"] as unknown[]).map(String) : [],
        url: typeof f["url"] === "string" ? f["url"] : null,
      });
    } else if (job.state === "failed") {
      summary.errors.push({ ...base, error: job.reason ?? "failed without a recorded reason" });
    }
    const tracker = job.tracker;
    if (tracker && tracker["status"] === "failed") {
      summary.errors.push({ ...base, error: `tracker not written: ${String(tracker["error"] ?? "unknown error")}` });
    }
  }
  for (const v of store.drafts.mismatchedFormValues(run.id)) {
    summary.mismatches.push({ ...describe(byId.get(v.jobId), v.jobId), field: v.field, value: v.value, resolved: v.resolved, source: v.source, ref: v.ref });
  }
  return summary;
}

export function renderSummary(s: RunSummary): string {
  const name = (j: SummaryJob): string => [j.company, j.title].filter(Boolean).join(", ") || j.id;
  const ended = s.run.status === "running" ? "(still running)" : s.run.updatedAt;
  const lines = [
    `# Run summary: ${s.run.id}`,
    "",
    `- Started: ${s.run.startedAt}`,
    `- ${s.run.status === "finished" ? "Finished" : s.run.status === "stopped" ? "Stopped" : "Now"}: ${ended}`,
    `- Dry run: ${s.run.dryRun ? "yes" : "no"}`,
    `- Status: ${s.run.status} in phase ${s.run.phase}`,
    ...(s.run.stopReason ? [`- Reason: ${s.run.stopReason}`] : []),
    `- Time: ${s.minutes} minutes`,
    `- Model use: ${s.usage.calls} calls, ${s.usage.totalTokens} tokens (${s.usage.promptTokens} prompt, ${s.usage.completionTokens} completion)`,
    "",
    "## Jobs",
    "",
    "| State | Jobs |",
    "| --- | --- |",
    ...JOB_STATES.filter((st) => (s.counts[st] ?? 0) > 0).map((st) => `| ${st} | ${s.counts[st] ?? 0} |`),
    "",
    `## Submitted (${s.submitted.length})`,
    "",
    ...(s.submitted.length === 0 ? ["None."] : s.submitted.map((j) => `- ${name(j)}: ${j.url ?? ""} (proof: ${j.proof.folder ?? "deleted"})`)),
    "",
    `## Queued for you (${s.queued.length})`,
    "",
    ...(s.queued.length === 0 ? ["None."] : s.queued.map((j) => `- ${name(j)}: ${j.reason ?? ""}`)),
    "",
    `## Needs you (${s.flagged.length})`,
    "",
    ...(s.flagged.length === 0
      ? ["None."]
      : s.flagged.map((j) => `- ${name(j)}: ${[j.kind, j.detail].filter(Boolean).join(": ")}${j.questions.length ? ` (questions: ${j.questions.join("; ")})` : ""}`)),
    "",
    `## Errors (${s.errors.length})`,
    "",
    ...(s.errors.length === 0 ? ["None."] : s.errors.map((j) => `- ${name(j)}: ${j.error}`)),
    "",
  ];
  if (s.mismatches.length > 0) {
    lines.push(
      `## Form values that differ from their source (${s.mismatches.length})`,
      "",
      ...s.mismatches.map((m) => `- ${name(m)}: ${m.field} = "${m.value}", ${m.source} ${m.ref} says "${m.resolved ?? ""}"`),
      "",
    );
  }
  if (s.modelProxy) {
    lines.push(
      "## Model endpoint",
      "",
      ...(s.modelProxy.outageSeconds !== null ? [`- Outage: ${s.modelProxy.outageSeconds} s, last error: ${s.modelProxy.lastError ?? ""}`] : []),
      `- Model calls: ${s.modelProxy.calls.total} (${s.modelProxy.calls.ok} ok, ${s.modelProxy.calls.busy} busy, ${s.modelProxy.calls.failed} failed, ${s.modelProxy.calls.fallbacks} sent to the vision model)`,
      ...(s.modelProxy.models
        ? [`- Models: text ${chainLine(s.modelProxy.models.text)}, vision ${chainLine(s.modelProxy.models.vision)}`]
        : []),
      "",
    );
  }
  return lines.join("\n");
}

/** Writes {dir}/{run id}.md and .json; each replaces the file whole, so a reader never sees half. */
function chainLine(chain: NonNullable<ModelSnapshot["models"]>["text"]): string {
  const missing = chain.missing.length > 0 ? ` (not found: ${chain.missing.join(", ")})` : "";
  return `${chain.active ?? "none available"}${missing}`;
}

export function writeRunSummary(store: RunStore, dir: string, run: Run, now: Date, modelProxy: ModelSnapshot | null = null): RunSummary {
  const s = buildSummary(store, run, now, modelProxy);
  mkdirSync(dir, { recursive: true });
  for (const [ext, text] of [
    ["md", renderSummary(s)],
    ["json", `${JSON.stringify(s, null, 2)}\n`],
  ] as const) {
    writeFileAtomic(join(dir, `${run.id}.${ext}`), text);
  }
  return s;
}

/** Has `store` write every ended run's summary into `dir`. */
export function summariseRunEnds(store: RunStore, dir: string, now: () => Date, modelProxy: () => ModelSnapshot | null = () => null): void {
  store.lifecycle.onRunEnd((run) => {
    writeRunSummary(store, dir, run, now(), modelProxy());
  });
}