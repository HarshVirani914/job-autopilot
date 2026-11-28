// Keep going (v2): the pipeline loop for a Mac that stays on at home. Nights are unattended
// runs on a schedule; with the loop on, the review UI starts a live run, waits when it ends
// for a pause of random length, and starts the next one, until the user stops it. The pauses
// and the boards' own limits are what keep a board from seeing a bot:
//
// - a pause between runs, random between the user's minimum and maximum, doubled after each
//   run that applied to nothing (up to 3 times, at most 6 hours), so a loop with nothing new
//   to do slows down instead of reading the same boards again and again;
// - the run window: with it on (22:00 to 07:00 by default) the loop waits for it to open, so
//   a daytime loop needs the window turned off in Settings;
// - everything inside a run stays as it is: the boards' caps per night, the random gaps
//   between actions on a site, the site stops, and applications that rotate across portals
//   (RunStore.claimApplication).
//
// The caps count per night (the window's opening date), so a loop that reaches them has the
// boards that are used up waiting for the next night while the others go on.
//
// Stopping the run from the dashboard (or `autopilot stop`) turns the loop off. State is in
// {servicesDir}/loop.json, so a restart of the review UI keeps it.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { loadPipelineConfig } from "../pacing/config.ts";
import { windowAt } from "../pacing/window.ts";
import type { RunStore } from "../pipeline/store.ts";
import { applyNowState, RESUME_MESSAGE, startHermes, type ApplyNowConfig } from "./apply-now.ts";
import { ReviewError } from "./morning.ts";

export interface LoopState {
  enabled: boolean;
  /** The pause between two runs: a random number of minutes between these. */
  pauseMinMinutes: number;
  pauseMaxMinutes: number;
  /** When the next run may start; null while one is running (or not yet decided). */
  nextAt: string | null;
  /** True once the loop has seen a run of its own, so the end of it starts the pause. */
  watching: boolean;
  /** Runs in a row that applied to nothing. */
  emptyRuns: number;
  /** Why it waits, or why it stopped; shown on Tonight. */
  note: string | null;
  runsStarted: number;
}

export const DEFAULT_LOOP: LoopState = {
  enabled: false,
  pauseMinMinutes: 30,
  pauseMaxMinutes: 90,
  nextAt: null,
  watching: false,
  emptyRuns: 0,
  note: null,
  runsStarted: 0,
};

export const MAX_PAUSE_MINUTES = 360;
const MAX_DOUBLINGS = 3;

export interface LoopDeps {
  store: RunStore;
  apply: ApplyNowConfig | null;
  /** Where loop.json lives. */
  dir: string;
  pipelinePath: string;
  now: () => Date;
  /** [0, 1): the pause's random part; Math.random unless a test fixes it. */
  random?: () => number;
  /** Starts a fresh live run; returns the agent's pid. The seam tests replace. */
  start?: (how: "fresh" | "resume") => number;
}

const file = (dir: string): string => join(dir, "loop.json");

export function readLoop(dir: string): LoopState {
  try {
    const raw = JSON.parse(readFileSync(file(dir), "utf8")) as Partial<LoopState>;
    return { ...DEFAULT_LOOP, ...raw };
  } catch {
    return { ...DEFAULT_LOOP };
  }
}

function writeLoop(dir: string, state: LoopState): LoopState {
  mkdirSync(dirname(file(dir)), { recursive: true });
  const tmp = `${file(dir)}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file(dir));
  return state;
}

const pause = (s: LoopState, random: () => number): number => {
  const span = Math.max(0, s.pauseMaxMinutes - s.pauseMinMinutes);
  const base = s.pauseMinMinutes + random() * span;
  return Math.min(MAX_PAUSE_MINUTES, base * 2 ** Math.min(s.emptyRuns, MAX_DOUBLINGS));
};

/** What the dashboard changes: on or off, and the pause's range. */
export function setLoop(dir: string, body: Record<string, unknown>, now: Date): LoopState {
  const state = readLoop(dir);
  const minutes = (v: unknown, name: string): number => {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 1 || v > MAX_PAUSE_MINUTES) throw new ReviewError(400, `${name} is a number of minutes from 1 to ${MAX_PAUSE_MINUTES}.`);
    return Math.round(v);
  };
  if (body["pauseMinMinutes"] !== undefined) state.pauseMinMinutes = minutes(body["pauseMinMinutes"], "pauseMinMinutes");
  if (body["pauseMaxMinutes"] !== undefined) state.pauseMaxMinutes = minutes(body["pauseMaxMinutes"], "pauseMaxMinutes");
  if (state.pauseMaxMinutes < state.pauseMinMinutes) throw new ReviewError(400, "The longest pause is shorter than the shortest.");
  if (body["enabled"] !== undefined) {
    if (typeof body["enabled"] !== "boolean") throw new ReviewError(400, "enabled is true or false.");
    if (body["enabled"] && !state.enabled) Object.assign(state, { enabled: true, nextAt: now.toISOString(), watching: false, emptyRuns: 0, note: "Starting a run." });
    if (!body["enabled"]) Object.assign(state, { enabled: false, nextAt: null, watching: false, note: null });
  }
  return writeLoop(dir, state);
}

/** The only stop the loop resumes by itself: the run window closing on the run (pacing/tools.ts). */
const WINDOW_STOP = /^run window closed/;

/** Why the loop must not go on after this run, or null: a stop by the user, or by anything but the window. */
function haltedFor(run: { status: string; stopReason: string | null } | undefined): string | null {
  if (run?.status !== "stopped") return null;
  const reason = run.stopReason ?? "";
  if (WINDOW_STOP.test(reason)) return null;
  if (reason.startsWith("stopped by the user")) return "You stopped the run, so the loop stopped.";
  return `The run was stopped (${reason || "no reason given"}), so the loop stopped: look at it, then turn Keep going on again.`;
}

/** One look at the loop: starts a run when it is time, notes a run's end. Safe to call often. */
export function tickLoop(deps: LoopDeps): LoopState {
  const state = readLoop(deps.dir);
  if (!state.enabled) return state;
  const now = deps.now();
  const random = deps.random ?? Math.random;
  const save = (change: Partial<LoopState>): LoopState => writeLoop(deps.dir, { ...state, ...change });
  const run = deps.store.latestRun();
  const working = (deps.apply ? applyNowState(deps.store, deps.apply, deps.now).hermesRunning : false) || run?.status === "running";

  if (working) return state.watching && state.nextAt === null ? state : save({ watching: true, nextAt: null, note: "A run is working." });

  // Idle. A run of the loop's has just ended: say how it went, and start the pause.
  if (state.watching) {
    const halted = haltedFor(run);
    if (halted) return save({ enabled: false, watching: false, nextAt: null, note: halted });
    const applied = run ? deps.store.jobs(run.id).filter((j) => j.state === "submitted").length : 0;
    const next: LoopState = { ...state, emptyRuns: applied > 0 ? 0 : state.emptyRuns + 1 };
    const minutes = pause(next, random);
    return save({
      emptyRuns: next.emptyRuns,
      watching: false,
      nextAt: new Date(now.getTime() + minutes * 60_000).toISOString(),
      note: `Last run applied to ${applied}. Next run in about ${Math.round(minutes)} minutes.`,
    });
  }

  // A run stopped for any reason but the window's closing is not the loop's to resume.
  const halted = haltedFor(run);
  if (halted) return save({ enabled: false, nextAt: null, note: halted });
  if (state.nextAt === null) return save({ nextAt: now.toISOString() });
  if (now.getTime() < Date.parse(state.nextAt)) return state;

  // Time to start. The run window, when it is on, decides when the boards may be worked.
  try {
    const window = windowAt(loadPipelineConfig(deps.pipelinePath), now);
    if (window.enabled && !window.open && window.opensAt) {
      return save({ nextAt: window.opensAt, note: "Waiting for the run window to open. Turn the window off in Settings to run in the day." });
    }
  } catch {
    // An unreadable pipeline.yml stops the run itself with its own message.
  }
  if (!deps.apply && !deps.start) return save({ note: "Starting a run is not set up on this server." });
  try {
    // A run the window closed on (stopped, its jobs carried over) is resumed; otherwise a fresh live run.
    const how = run?.status === "stopped" ? "resume" : "fresh";
    const pid = deps.start
      ? deps.start(how)
      : how === "resume"
        ? startHermes(deps.apply as ApplyNowConfig, RESUME_MESSAGE)
        : startHermes(deps.apply as ApplyNowConfig, "Start a live run now.", { refresh: true });
    return save({ watching: true, nextAt: null, runsStarted: state.runsStarted + 1, note: `Run started (process ${pid}).` });
  } catch (error) {
    // Could not start (the agent is not set up, say): try again later rather than every minute.
    return save({ nextAt: new Date(now.getTime() + 10 * 60_000).toISOString(), note: `Could not start a run: ${error instanceof Error ? error.message : String(error)}` });
  }
}

export function loopExists(dir: string): boolean {
  return existsSync(file(dir));
}

/** What the dashboard shows: the state, and the time the clock showed. */
export function loopView(dir: string, now: Date): LoopState & { at: string } {
  return { ...readLoop(dir), at: now.toISOString() };
}
