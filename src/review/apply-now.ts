// Apply now (#102): from the review UI, start Hermes on the jobs Harsh approved or handed
// back, instead of waiting for the next night. With no run open it asks Hermes for an
// apply-only run (start_run apply_only, which applies only those jobs); with the run
// stopped it asks Hermes to resume it. A running run takes them at its next
// next_application already, so there is nothing to start.
//
// Hermes runs detached, as `scripts/autopilot.sh run` starts it: its pid in
// {servicesDir}/{name}.pid and its output appended to {servicesDir}/{name}.log, so the
// launcher's status and down see it too.

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { StateError, type RunStore } from "../pipeline/store.ts";

export interface ApplyNowConfig {
  /** The hermes command (a name on PATH, or a path). */
  command: string;
  /** The Hermes profile the run uses: job-autopilot, or job-autopilot-acceptance. */
  profile: string;
  /** Where the hermes pid file and log go: the launcher's runs/services. */
  servicesDir: string;
  /** The launcher's name for the Hermes process: hermes, or acceptance-hermes. */
  name: string;
  /** The working directory Hermes starts in: the repository. */
  cwd: string;
}

export interface ApplyNowState {
  /** apply: start an apply-only run. resume: resume the stopped run. null: nothing to start now (see reason). */
  action: "apply" | "resume" | null;
  /** Why nothing can be started now, or null. */
  reason: string | null;
  /** What the next live run would take over: approved queued jobs and jobs handed back after their run. */
  pending: { approved: number; handedBack: number };
  /** Hermes started from here (or by `autopilot.sh run`) is still working. */
  hermesRunning: boolean;
}

export const APPLY_MESSAGE =
  "Apply now: start an apply-only run (start_run with apply_only true) for the jobs I approved or handed back, apply to each, and report.";
export const RESUME_MESSAGE = "Resume the stopped run now and carry on from its phase.";

export function applyNowState(store: RunStore, cfg: ApplyNowConfig | null): ApplyNowState {
  const pending = store.carryPending();
  const hermesRunning = cfg ? hermesPid(cfg) !== null : false;
  const nothing = (reason: string): ApplyNowState => ({ action: null, reason, pending, hermesRunning });
  if (!cfg) return nothing("Apply now is not set up on this review server.");
  if (hermesRunning) return nothing("Hermes is already working; it takes the jobs when it gets to them.");
  const held = store.heldTab();
  if (held) return nothing(`You hold the tab of job ${held.jobId}; press Done or Continue there first.`);
  const run = store.latestRun();
  if (run?.status === "running") return nothing("The run in progress takes approved and handed-back jobs at its next application.");
  if (run?.status === "stopped") return { action: "resume", reason: null, pending, hermesRunning };
  if (pending.approved + pending.handedBack === 0) return nothing("No job is approved or handed back yet.");
  return { action: "apply", reason: null, pending, hermesRunning };
}

/** Starts Hermes for the state's action; refuses when there is none. */
export function applyNow(store: RunStore, cfg: ApplyNowConfig | null): { action: "apply" | "resume"; pid: number } {
  const state = applyNowState(store, cfg);
  if (!cfg || state.action === null) throw new StateError(state.reason ?? "Nothing to start.");
  mkdirSync(cfg.servicesDir, { recursive: true });
  const log = openSync(join(cfg.servicesDir, `${cfg.name}.log`), "a");
  try {
    const message = state.action === "apply" ? APPLY_MESSAGE : RESUME_MESSAGE;
    const child = spawn(cfg.command, ["-p", cfg.profile, "chat", "-Q", "-s", "job-autopilot-run", "-q", message], {
      cwd: cfg.cwd,
      detached: true,
      stdio: ["ignore", log, log],
    });
    if (child.pid === undefined) throw new StateError(`Hermes could not be started (${cfg.command}).`);
    child.on("error", (error) => process.stderr.write(`apply now: hermes failed: ${error.message}\n`));
    child.unref();
    writeFileSync(join(cfg.servicesDir, `${cfg.name}.pid`), `${child.pid}\n`);
    return { action: state.action, pid: child.pid };
  } finally {
    closeSync(log);
  }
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
