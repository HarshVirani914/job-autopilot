// Apply now (#102): from the review UI, start Hermes on the jobs the user approved or handed
// back, instead of waiting for the next night. With no run open it asks Hermes for an
// apply-only run (start_run apply_only, which applies only those jobs); with the run
// stopped it asks Hermes to resume it; with the run running in phase applying but no
// agent on it (Hermes ended or died, and nothing moved for a while) it asks Hermes to
// carry on with it. A run whose agent is at work takes the jobs at its next
// next_application already, so there is nothing to start.
//
// watchAutoApply (#104) does the same by itself: whenever the user hands a job back and no
// agent will take it, the review UI starts Hermes for it, once per hand-back, so a
// resolved job is always finished. Approved jobs go along with it.
//
// Hermes runs detached, as `scripts/otium.sh run` starts it: its pid in
// {servicesDir}/{name}.pid and its output appended to {servicesDir}/{name}.log, so the
// launcher's status and down see it too.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { StateError, type RunStore } from "../pipeline/store.ts";
import { AGENT_INFO, agentLaunch, type AgentConnection, type AgentKind } from "./agents.ts";
import { errorMessage } from "../util/error.ts";

export interface ApplyNowConfig {
  /** The hermes command (a name on PATH, or a path). */
  command: string;
  /** The Hermes profile the run uses: otium, or otium-acceptance. */
  profile: string;
  /** Where the hermes pid file and log go: the launcher's runs/services. */
  servicesDir: string;
  /** The launcher's name for the Hermes process: hermes, or acceptance-hermes. */
  name: string;
  /** The working directory Hermes starts in: the repository. */
  cwd: string;
  /**
   * The agent harness to start, read at each start so a change on Settings applies at once:
   * hermes (the default), claude, antigravity or codex, and its command ("" for the usual one).
   */
  agent?: () => { kind: AgentKind; command: string; model?: string; effort?: string };
  /** Where an agent other than Hermes reaches the pipeline and the browser proxy; null when the stack did not say. */
  connection?: () => AgentConnection | null;
  /**
   * The launcher script (scripts/otium.sh). When set, a run started from here first runs its
   * `refresh-collection` (the newest collected set, as `up` fetches it), so a run in the day
   * discovers from a fresh set too, not the one the stack started with. Not set for the acceptance stack.
   */
  refreshWith?: string;
}

export type ApplyNowAction = "apply" | "resume" | "continue";

export interface ApplyNowState {
  /**
   * apply: start an apply-only run. resume: resume the stopped run. continue: the run is
   * running in phase applying with no agent on it; start Hermes to carry on with it.
   * null: nothing to start now (see reason).
   */
  action: ApplyNowAction | null;
  /** Why nothing can be started now, or null. */
  reason: string | null;
  /** What the next live run would take over: approved queued jobs and jobs handed back after their run. */
  pending: { approved: number; handedBack: number };
  /** Hermes started from here (or by `otium.sh run`) is still working. */
  hermesRunning: boolean;
}

export const APPLY_MESSAGE =
  "Apply now: start an apply-only run (start_run with apply_only true) for the jobs I approved or handed back, apply to each, and report.";
export const RESUME_MESSAGE = "Resume the stopped run now and carry on from its phase.";
export const CONTINUE_MESSAGE =
  "The running run lost its agent: carry on with it from its current phase (get_status), taking the jobs next_application hands out (handed-back ones come first), then finish the run.";

const MESSAGES: Record<ApplyNowAction, string> = { apply: APPLY_MESSAGE, resume: RESUME_MESSAGE, continue: CONTINUE_MESSAGE };

/** How long a running run must show no movement before it counts as having no agent. */
export const IDLE_MS = 10 * 60_000;

export function applyNowState(store: RunStore, cfg: ApplyNowConfig | null, now: () => Date = () => new Date(), idleMs = IDLE_MS): ApplyNowState {
  const pending = store.applications.carryPending();
  const hermesRunning = cfg ? hermesPid(cfg) !== null : false;
  const nothing = (reason: string): ApplyNowState => ({ action: null, reason, pending, hermesRunning });
  if (!cfg) return nothing("Apply now is not set up on this review server.");
  if (hermesRunning) return nothing(`${agentName(cfg)} is already working; it takes the jobs when it gets to them.`);
  const held = store.applications.heldTab();
  if (held) return nothing(`You hold the tab of job ${held.jobId}; press Done or Continue there first.`);
  const run = store.latestRun();
  if (run?.status === "running") {
    const idle = now().getTime() - lastActivity(store, run.id, run.updatedAt);
    if (run.phase === "applying" && idle >= idleMs) return { action: "continue", reason: null, pending, hermesRunning };
    return nothing("The run in progress takes approved and handed-back jobs at its next application.");
  }
  if (run?.status === "stopped") return { action: "resume", reason: null, pending, hermesRunning };
  if (pending.approved + pending.handedBack === 0) return nothing("No job is approved or handed back yet.");
  return { action: "apply", reason: null, pending, hermesRunning };
}

/** Starts Hermes for the state's action; refuses when there is none. */
export function applyNow(
  store: RunStore,
  cfg: ApplyNowConfig | null,
  now: () => Date = () => new Date(),
  idleMs = IDLE_MS,
): { action: ApplyNowAction; pid: number } {
  const state = applyNowState(store, cfg, now, idleMs);
  if (!cfg || state.action === null) throw new StateError(state.reason ?? "Nothing to start.");
  return { action: state.action, pid: startHermes(cfg, MESSAGES[state.action]) };
}

/** Present while a run's collected set is being fetched, before its agent starts. */
export const PREPARING_FILE = "preparing";

/** Whether a run started from here is still fetching the newest postings (up to 30 minutes, then a read of the boards here). */
export function preparingRun(cfg: ApplyNowConfig | null): boolean {
  return cfg !== null && existsSync(join(cfg.servicesDir, PREPARING_FILE)) && hermesPid(cfg) !== null;
}

/** The chosen agent's name on screen. */
export function agentName(cfg: ApplyNowConfig): string {
  return AGENT_INFO[cfg.agent?.().kind ?? "hermes"].label;
}

/**
 * Starts the chosen agent detached with `message` (Hermes on its run skill, as
 * `scripts/otium.sh run` does, or Claude Code, Antigravity CLI or Codex headless); returns its
 * pid. Its pid and output go where Hermes's go, so the launcher's status and down and the
 * on-demand stack's idle watch see any agent the same way.
 */
export function startHermes(cfg: ApplyNowConfig, message: string, options: { refresh?: boolean } = {}): number {
  const chosen = cfg.agent?.() ?? { kind: "hermes" as const, command: "" };
  const launch = agentLaunch(
    {
      kind: chosen.kind,
      command: chosen.kind === "hermes" ? chosen.command || cfg.command : chosen.command,
      hermesProfile: cfg.profile,
      repo: cfg.cwd,
      dir: join(cfg.servicesDir, "agents", chosen.kind),
      connection: cfg.connection?.() ?? null,
      model: chosen.model ?? "",
      effort: chosen.effort ?? "",
    },
    message,
  );
  mkdirSync(cfg.servicesDir, { recursive: true });
  const log = openSync(join(cfg.servicesDir, `${cfg.name}.log`), "a");
  try {
    // A fresh run reads the newest collected set first (a failed fetch is not a failed start: the
    // launcher says so in the log and discovery reads the boards itself).
    const refresh = options.refresh === true && cfg.refreshWith !== undefined;
    const command = refresh ? "bash" : launch.command;
    // A marker file while it reads, so Tonight can say what the wait is (preparingRun).
    const marker = join(cfg.servicesDir, PREPARING_FILE);
    const args = refresh
      ? ["-c", 'marker="$1"; script="$2"; shift 2; : > "$marker"; bash "$script" refresh-collection || true; rm -f "$marker"; exec "$@"', "refresh", marker, cfg.refreshWith as string, launch.command, ...launch.args]
      : launch.args;
    const child = spawn(command, args, {
      cwd: launch.cwd,
      env: { ...process.env, ...launch.env },
      detached: true,
      stdio: ["ignore", log, log],
    });
    if (child.pid === undefined) throw new StateError(`${AGENT_INFO[chosen.kind].label} could not be started (${launch.command}).`);
    child.on("error", (error) => process.stderr.write(`apply now: ${chosen.kind} failed: ${error.message}\n`));
    child.unref();
    writeFileSync(join(cfg.servicesDir, `${cfg.name}.pid`), `${child.pid}\n`);
    return child.pid;
  } finally {
    closeSync(log);
  }
}

/** The latest moment anything moved in the run: a job's state, an application step, or the run itself. */
function lastActivity(store: RunStore, runId: string, runUpdatedAt: string): number {
  let latest = Date.parse(runUpdatedAt);
  // Any agent's tool call counts: a night driven by Claude Code or Antigravity from its own app is at work too.
  for (const agent of store.usage.agents(runId)) latest = Math.max(latest, Date.parse(agent.lastSeen));
  for (const job of store.jobs.inRun(runId)) {
    latest = Math.max(latest, Date.parse(job.updatedAt));
    if (job.state !== "applying") continue;
    const app = store.applications.application(job.id);
    const step = app?.steps.at(-1)?.at ?? app?.claimedAt;
    if (step) latest = Math.max(latest, Date.parse(step));
  }
  return latest;
}

/**
 * The hand-backs no agent has taken yet, each as a key (job and when it was handed back):
 * those carried to a later run, and those released into the latest run that is stopped or
 * running.
 */
export function waitingHandbacks(store: RunStore): string[] {
  const keys = store.applications.pendingHandbacks().map((h) => `${h.jobId}@${h.at}`);
  const run = store.latestRun();
  if (run && run.status !== "finished") {
    for (const job of store.jobs.inRun(run.id)) {
      if (job.state !== "released") continue;
      const at = store.applications.application(job.id)?.handoff?.at;
      if (at) keys.push(`${job.id}@${at}`);
    }
  }
  return keys;
}

/**
 * Every `ms`, starts Hermes by itself (#104) when a job the user handed back waits and no agent
 * will take it: the state's action (apply, resume or continue). Each hand-back triggers one
 * start at most, so a Hermes that fails is not started over and over; Apply now is still
 * there. Returns a function that stops the watch.
 */
export function watchAutoApply(
  store: RunStore,
  cfg: ApplyNowConfig,
  ms: number,
  opts: { now?: () => Date; idleMs?: number; log?: (line: string) => void } = {},
): () => void {
  const now = opts.now ?? (() => new Date());
  const log = opts.log ?? ((line: string) => process.stdout.write(`${line}\n`));
  const tried = new Set<string>();
  const tick = (): void => {
    try {
      const fresh = waitingHandbacks(store).filter((k) => !tried.has(k));
      if (fresh.length === 0) return;
      const state = applyNowState(store, cfg, now, opts.idleMs ?? IDLE_MS);
      if (state.action === null) return;
      for (const key of fresh) tried.add(key);
      const started = applyNow(store, cfg, now, opts.idleMs ?? IDLE_MS);
      log(`auto apply: started Hermes (${started.action}, pid ${started.pid}) for ${fresh.length} handed-back job(s)`);
    } catch (error) {
      log(`auto apply: ${errorMessage(error)}`);
    }
  };
  const timer = setInterval(tick, ms);
  timer.unref();
  return () => clearInterval(timer);
}

/** The pid of a Hermes that is still running, from the pid file, or null. */
function hermesPid(cfg: ApplyNowConfig): number | null {
  const file = join(cfg.servicesDir, `${cfg.name}.pid`);
  if (!existsSync(file)) return null;
  const pid = Number(readFileSync(file, "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}
