// The morning review (issue #25): what the review UI shows and does besides the needs-you
// queue. Provisional library items are approved (as they are or edited) or rejected
// through the Resumes promote command, `node cv/provisional.mjs approve|reject`, called as
// a black box. Queued jobs are approved (released on a later night's run, a LinkedIn-only
// one included since #71) or skipped; a skip sets the tracker row to Skipped through the Resumes
// tracker script (`cv/tracker.mjs set`), the one tracker write the review makes. Answers Harsh gives to flagged questions are saved into
// answers.yml. Tracker history is read from the tracker file. The vault is
// not opened here: the review server never holds its key, and the UI shows how to open
// it on the Mac (scripts/autopilot.sh vault).

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parse, parseDocument, isMap, isSeq } from "yaml";

import { loadAnswers, lookupAnswer } from "../answers/bank.ts";
import { setStatus, TRACKER_STATUSES, type TrackerStatus } from "../gate/tracker.ts";
import { StateError, type RunStore } from "../pipeline/store.ts";

export interface MorningConfig {
  /** The Resumes repository: cv/provisional.mjs and library/provisional.yml; null turns provisional decisions off. */
  resumesDir: string | null;
  /** Harsh's tracker file (applications/tracker.yml), read only; null when not mounted. */
  trackerPath: string | null;
  answersPath: string;
  node: string;
  timeoutMs: number;
}

/** A request the morning review refuses; `status` is the HTTP status. */
export class ReviewError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// ---- provisional text ----

export interface ProvisionalItem {
  id: string;
  kind: string;
  forApp: string | null;
  story: string | null;
  en: string | null;
  de: string | null;
  sources: string[];
  critical: boolean;
  reasons: string[];
  proposed: string | null;
}

function provisionalFile(cfg: MorningConfig): string {
  if (!cfg.resumesDir) throw new ReviewError(503, "The review server has no Resumes repository (AUTOPILOT_RESUMES).");
  return join(cfg.resumesDir, "library", "provisional.yml");
}

export function provisionalItems(store: RunStore, cfg: MorningConfig): ProvisionalItem[] {
  const file = provisionalFile(cfg);
  if (!existsSync(file)) return [];
  const doc = parse(readFileSync(file, "utf8")) as { items?: unknown } | null;
  const items = Array.isArray(doc?.items) ? (doc.items as Record<string, unknown>[]) : [];
  const str = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
  return items
    .filter((i) => typeof i === "object" && i !== null && typeof i["id"] === "string")
    .map((i) => {
      const id = i["id"] as string;
      const p = store.proposal(id);
      return {
        id,
        kind: str(i["kind"]) ?? "",
        forApp: str(i["for_app"]),
        story: str(i["story"]),
        en: str(i["en"]),
        de: str(i["de"]),
        sources: Array.isArray(i["sources"]) ? (i["sources"] as unknown[]).map(String) : [],
        critical: p?.critical ?? i["critical"] === true,
        reasons: p?.reasons ?? [],
        proposed: str(i["proposed"]),
      };
    });
}

export interface ProvisionalDecisionInput {
  action: "approve" | "reject";
  /** Edited text; approve only. Omitted keeps the item's own. */
  en?: string;
  de?: string;
}

/** Approves (with optional edits) or rejects an item through `node cv/provisional.mjs`. */
export function decideProvisional(store: RunStore, cfg: MorningConfig, id: string, input: ProvisionalDecisionInput): { output: string } {
  const item = provisionalItems(store, cfg).find((i) => i.id === id);
  if (!item) throw new ReviewError(404, `No provisional item ${id}.`);
  const args = [join("cv", "provisional.mjs"), input.action, id];
  let edited = false;
  if (input.action === "approve") {
    for (const lang of ["en", "de"] as const) {
      const text = input[lang];
      if (text === undefined) continue;
      const trimmed = text.trim();
      if (trimmed === "") throw new ReviewError(400, `The ${lang.toUpperCase()} text is empty.`);
      // The promote command reads a value starting with "-" as its next flag.
      if (trimmed.startsWith("-")) throw new ReviewError(400, `The ${lang.toUpperCase()} text may not start with "-".`);
      if (trimmed !== (item[lang] ?? "").trim()) {
        args.push(`--${lang}`, trimmed);
        edited = true;
      }
    }
  }
  const r = spawnSync(cfg.node, args, { cwd: cfg.resumesDir ?? undefined, encoding: "utf8", timeout: cfg.timeoutMs });
  const output = (r.error ? r.error.message : `${r.stdout ?? ""}${r.stderr ?? ""}`).trim();
  const ok = !r.error && r.status === 0;
  store.addProvisionalDecision({ itemId: id, decision: input.action, edited, ok, output });
  if (!ok) throw new ReviewError(502, `cv/provisional.mjs ${input.action} failed: ${output || `exit ${String(r.status ?? r.signal)}`}`);
  return { output };
}

// ---- queued jobs ----

export interface QueuedView {
  id: string;
  runId: string;
  dryRun: boolean;
  queuedAt: string;
  company: string | null;
  title: string | null;
  location: string | null;
  score: number | null;
  reason: string | null;
  folder: string | null;
  applyUrl: string | null;
  decision: "approved" | "skipped" | null;
  decidedAt: string | null;
  releasedInRun: string | null;
  releasedAt: string | null;
}

export function queuedJobs(store: RunStore): QueuedView[] {
  const dry = new Map(store.runs().map((r) => [r.id, r.dryRun]));
  return store.queuedJobs().map((q) => {
    const fm = q.draft?.frontMatter ?? {};
    const live = q.job.sources.find((s) => !s.removed) ?? q.job.sources[0];
    return {
      id: q.job.id,
      runId: q.runId,
      dryRun: dry.get(q.runId) ?? false,
      queuedAt: q.job.updatedAt,
      company: (typeof fm["company"] === "string" && fm["company"]) || q.job.company,
      title: (typeof fm["role"] === "string" && fm["role"]) || q.job.title,
      location: q.job.location,
      score: q.job.score,
      reason: q.decision === "skipped" ? null : q.job.reason,
      folder: q.draft ? `applications/${q.draft.app}` : null,
      applyUrl: live?.applyUrl ?? null,
      decision: q.decision,
      decidedAt: q.decidedAt,
      releasedInRun: q.releasedInRun,
      releasedAt: q.releasedAt,
    };
  });
}

export function decideQueued(store: RunStore, cfg: MorningConfig, jobId: string, decision: "approved" | "skipped"): QueuedView {
  const view = queuedJobs(store).find((q) => q.id === jobId);
  if (!view) throw new ReviewError(404, `No queued job ${jobId}.`);
  // The row is written first, so a failed write leaves the job undecided and Skip can be
  // retried. A dry run never wrote a row, and a job without a draft has no folder.
  if (decision === "skipped" && !view.dryRun && view.folder) {
    if (!cfg.resumesDir) throw new ReviewError(503, "The review server has no Resumes repository (AUTOPILOT_RESUMES), so the tracker cannot be set to Skipped.");
    const failure = setStatus({ resumesDir: cfg.resumesDir, node: cfg.node, timeoutMs: cfg.timeoutMs }, view.folder, "Skipped");
    if (failure) throw new ReviewError(502, `The job was not skipped: the tracker could not be set to Skipped (${failure}).`);
  }
  try {
    store.decideQueued(view.runId, jobId, decision);
  } catch (error) {
    if (error instanceof StateError) throw new ReviewError(409, error.message);
    throw error;
  }
  const after = queuedJobs(store).find((q) => q.id === jobId);
  if (!after) throw new Error(`Queued job ${jobId} vanished.`);
  return after;
}

// ---- answers ----

export interface PendingQuestion {
  question: string;
  jobs: { id: string; company: string | null; title: string | null }[];
}

export interface AnswersView {
  path: string;
  entries: { id: string; questions: string[]; answer: string }[];
  /** Questions flagged jobs asked that answers.yml does not answer yet. */
  pending: PendingQuestion[];
  error: string | null;
}

export function answersView(store: RunStore, cfg: MorningConfig): AnswersView {
  let entries: ReturnType<typeof loadAnswers> = [];
  let error: string | null = null;
  try {
    entries = loadAnswers(cfg.answersPath);
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  const pending = new Map<string, PendingQuestion>();
  for (const run of store.runs()) {
    const jobs = new Map(store.jobs(run.id).map((j) => [j.id, j]));
    for (const app of store.applications(run.id)) {
      const questions = app.flag?.["questions"];
      if (!Array.isArray(questions)) continue;
      const job = jobs.get(app.jobId);
      for (const q of questions.map(String)) {
        // Required: an optional diversity question's rule answer does not count as saved.
        if (lookupAnswer(entries, q, true).status === "answered") continue;
        const p = pending.get(q) ?? { question: q, jobs: [] };
        if (!p.jobs.some((j) => j.id === app.jobId)) p.jobs.push({ id: app.jobId, company: job?.company ?? null, title: job?.title ?? null });
        pending.set(q, p);
      }
    }
  }
  return { path: cfg.answersPath, entries, pending: [...pending.values()], error };
}

export interface SaveAnswerInput {
  question: string;
  answer: string;
  /** An existing entry to add the question to as a new variant; otherwise a new entry (id from the question, or this id). */
  id?: string;
}

/**
 * Saves Harsh's answer to a flagged question into answers.yml: as a new variant of an
 * existing entry (the entry's answer is kept) or as a new entry. Comments and the other
 * entries stay as they are; the result must load as a valid answer bank, or nothing is
 * written. The file is rewritten in place, so links and permissions on it stay as they are.
 */
export function saveAnswer(cfg: MorningConfig, input: SaveAnswerInput): { id: string; created: boolean } {
  const question = input.question.trim();
  const answer = input.answer.trim();
  if (question === "") throw new ReviewError(400, "The question is empty.");
  const entries = loadAnswers(cfg.answersPath);
  if (lookupAnswer(entries, question, true).status === "answered") {
    throw new ReviewError(409, `answers.yml already answers "${question}".`);
  }
  const doc = parseDocument(readFileSync(cfg.answersPath, "utf8"));
  const list = doc.get("answers", true);
  if (!isSeq(list)) throw new ReviewError(409, `${cfg.answersPath} needs an answers list.`);
  let id = input.id?.trim() ?? "";
  let created = false;
  const existing = id ? list.items.find((it) => isMap(it) && it.get("id") === id) : undefined;
  if (existing && isMap(existing)) {
    const qs = existing.get("questions", true);
    if (!isSeq(qs)) throw new ReviewError(409, `Entry ${id} has no questions list.`);
    qs.add(doc.createNode(question));
  } else {
    if (answer === "") throw new ReviewError(400, "The answer is empty.");
    if (!id) id = uniqueId(question, new Set(entries.map((e) => e.id)));
    else if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) throw new ReviewError(400, "An id is lower-case letters, digits and dashes.");
    list.flow = false;
    list.add(doc.createNode({ id, questions: [question], answer }));
    created = true;
  }
  const text = doc.toString({ lineWidth: 0, defaultStringType: "QUOTE_DOUBLE", defaultKeyType: "PLAIN" });
  const check = mkdtempSync(join(tmpdir(), "autopilot-answers-"));
  try {
    writeFileSync(join(check, "answers.yml"), text);
    loadAnswers(join(check, "answers.yml"));
  } catch (error) {
    throw new ReviewError(409, `Not saved: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    rmSync(check, { recursive: true, force: true });
  }
  writeFileSync(cfg.answersPath, text);
  return { id, created };
}

function uniqueId(question: string, taken: Set<string>): string {
  const base =
    question
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
      .replace(/ß/g, "ss")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/g, "") || "answer";
  let id = base;
  for (let n = 2; taken.has(id); n++) id = `${base}-${n}`;
  return id;
}

// ---- tracker history ----

export interface HistoryView {
  tracker: Record<string, string>[];
  trackerError: string | null;
  /** The statuses Harsh can set a row to; empty when the server cannot run the tracker script. */
  statuses: string[];
  replies: {
    id: string;
    receivedAt: string;
    from: string;
    class: string;
    company: string | null;
    role: string | null;
    needsReview: boolean;
  }[];
  provisional: { itemId: string; decision: string; edited: boolean; ok: boolean; at: string }[];
}

export function history(store: RunStore, cfg: MorningConfig): HistoryView {
  let tracker: Record<string, string>[] = [];
  let trackerError: string | null = null;
  if (!cfg.trackerPath) {
    trackerError = "The review server has no tracker file (AUTOPILOT_TRACKER).";
  } else if (existsSync(cfg.trackerPath)) {
    try {
      const rows = parse(readFileSync(cfg.trackerPath, "utf8")) as unknown;
      const list = Array.isArray(rows) ? rows : [];
      tracker = list
        .filter((r): r is Record<string, unknown> => typeof r === "object" && r !== null)
        .map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v === null || v === undefined ? "" : String(v)])));
    } catch (error) {
      trackerError = `Cannot read ${cfg.trackerPath}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  return {
    tracker,
    trackerError,
    statuses: cfg.resumesDir ? [...TRACKER_STATUSES] : [],
    replies: store.replies().map((r) => ({
      id: r.id,
      receivedAt: r.receivedAt,
      from: r.from,
      class: r.class,
      company: r.company,
      role: r.role,
      needsReview: r.needsReview,
    })),
    provisional: store.provisionalDecisions().map((d) => ({ itemId: d.itemId, decision: d.decision, edited: d.edited, ok: d.ok, at: d.at })),
  };
}

/**
 * Harsh sets a tracker row's status by hand (2026-11-24), for example Applied for a job he
 * sent himself or Rejected for a reply the mail check did not match. The row is named by
 * its folder and changed only through the tracker script, as every other write is.
 */
export function setTrackerStatus(store: RunStore, cfg: MorningConfig, body: Record<string, unknown>): HistoryView {
  const { folder, status } = body;
  if (typeof folder !== "string" || folder.trim() === "") throw new ReviewError(400, "folder names the tracker row, for example applications/Acme_AIIntern.");
  if (typeof status !== "string" || !(TRACKER_STATUSES as readonly string[]).includes(status)) {
    throw new ReviewError(400, `status is one of ${TRACKER_STATUSES.join(", ")}.`);
  }
  if (!cfg.resumesDir) throw new ReviewError(503, "The review server has no Resumes folder, so it cannot run the tracker script.");
  const before = history(store, cfg);
  if (before.trackerError) throw new ReviewError(503, before.trackerError);
  const row = before.tracker.find((r) => r["folder"] === folder);
  if (!row) throw new ReviewError(404, `The tracker has no row for ${folder}.`);
  if (row["status"] !== status) {
    const failure = setStatus({ resumesDir: cfg.resumesDir, node: cfg.node, timeoutMs: cfg.timeoutMs }, folder, status as TrackerStatus);
    if (failure) throw new ReviewError(502, `The tracker could not be set to ${status}: ${failure}`);
  }
  return history(store, cfg);
}

// ---- vault ----

/** How Harsh opens the vault: on the Mac, never through the review server. */
export const VAULT_VIEW = {
  command: "scripts/autopilot.sh vault",
  location: "runs/vault.age in the job-autopilot folder",
  note: "The Vault page lists the accounts and shows a password when you ask, reading the key from your Keychain only then. The command decrypts it on your Mac too and prints each site's login email and password in your terminal.",
} as const;
