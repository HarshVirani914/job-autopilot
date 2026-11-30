// What Tonight and History show: the runs, their stages, and whether a run can be started now.

import { resolve } from "node:path";
import { loadBoards } from "../boards/config.ts";
import { readSessions, SESSION_FRESH_HOURS, sessionAgeHours } from "../boards/session.ts";
import { loadSearch } from "../discovery/search.ts";
import type { Phase } from "../pipeline/states.ts";
import { StateError, type Run, type RunStore, type RunUsage } from "../pipeline/store.ts";
import { agentName, applyNowState, preparingRun, startHermes, type ApplyNowConfig } from "./apply-now.ts";
import { agentLabel } from "./agents.ts";
import { ReviewError } from "./morning.ts";
import { chosen, type ChosenAgent, type ControlConfig, type RunMode } from "./control-config.ts";
import { readSchedule, nextOccurrence, type Schedule } from "./schedule.ts";

export interface Stage {
  phase: Phase;
  startedAt: string;
  /** Seconds in the phase: to the next phase, or to now (running) or the last change (stopped). */
  seconds: number;
}

export interface RunLine {
  id: string;
  /** The night's number: the run's position, oldest first, from 1. */
  number: number;
  startedAt: string;
  status: Run["status"];
  phase: Phase;
  dryRun: boolean;
  applyOnly: boolean;
  stopReason: string | null;
  minutes: number;
  counts: Record<string, number>;
  stages: Stage[];
  usage: RunUsage;
  /** The agents that called the pipeline in this run, the one heard from last first. */
  agents: AgentSeen[];
}

/** An agent the pipeline heard from in a run: any MCP client, started from here or from its own app. */
export interface AgentSeen {
  /** The MCP client's own name (hermes, claude-code, ...). */
  name: string;
  /** Its name on screen. */
  label: string;
  lastSeen: string;
  calls: number;
}

export interface TonightView {
  run: RunLine | null;
  /** How many jobs a night selects (batch_size in search.yml). */
  capacity: number;
  /** The run's jobs that were selected, oldest first, with their state: the night's slots. */
  slots: { id: string; company: string | null; title: string | null; state: string; updatedAt: string }[];
  schedule: Schedule | null;
  /** When the schedule starts the next night, or null. */
  nextAt: string | null;
  /** Whether a run can be started now, and why not. */
  canStart: { ok: boolean; reason: string | null };
  /** Stop, resume or continue: what Apply now would do. */
  applyNow: ReturnType<typeof applyNowState>;
  /** A run was started and is fetching the newest postings first; its agent starts when that is done. */
  preparing: boolean;
  /** The agent Start runs in (Settings changes it). */
  agent: ChosenAgent;
  /** The job boards the night reads and what the login preflight last found (otium login). */
  boards: BoardSessionLine[];
}

export interface BoardSessionLine {
  site: string;
  /** null: never checked. */
  status: "logged-in" | "logged-out" | "checkpoint" | null;
  checkedAt: string | null;
  /** The result is older than a night can rely on. */
  stale: boolean;
}

function agentsSeen(store: RunStore, runId: string): AgentSeen[] {
  return store.usage.agents(runId).map((a) => ({ name: a.name, label: agentLabel(a.name), lastSeen: a.lastSeen, calls: a.calls }));
}

const RUN_MESSAGES: Record<RunMode, string> = { live: "Start a live run now.", dry: "Start a dry run now." };
const SELECTED = new Set(["selected", "drafting", "drafted", "released", "queued", "applying", "needs-you", "submitted", "failed"]);

/** The run's phases in order with seconds spent in each; a repeated discovery round adds to its phase. */
export function stages(store: RunStore, run: Run, now: Date): Stage[] {
  const marks = store.lifecycle.runPhases(run.id);
  const end = run.status === "running" ? now.getTime() : Date.parse(run.updatedAt);
  const out: Stage[] = [];
  marks.forEach((m, i) => {
    if (m.phase === "finished") return;
    const next = marks[i + 1];
    const until = next ? Date.parse(next.at) : end;
    const prev = out.find((s) => s.phase === m.phase);
    const seconds = Math.max(0, Math.round((until - Date.parse(m.at)) / 1000));
    // A later discovery round returns to a phase: its time adds up.
    if (prev) prev.seconds += seconds;
    else out.push({ phase: m.phase, startedAt: m.at, seconds });
  });
  return out;
}

function runLine(store: RunStore, run: Run, number: number, now: Date): RunLine {
  const counts = store.jobs.stateCounts(run.id);
  const end = run.status === "running" ? now.getTime() : Date.parse(run.updatedAt);
  return {
    id: run.id,
    number,
    startedAt: run.startedAt,
    status: run.status,
    phase: run.phase,
    dryRun: run.dryRun,
    applyOnly: run.applyOnly,
    stopReason: run.stopReason,
    minutes: Math.max(0, Math.round((end - Date.parse(run.startedAt)) / 60_000)),
    counts,
    stages: stages(store, run, now),
    usage: store.usage.ofRun(run.id),
    agents: agentsSeen(store, run.id),
  };
}

/** Every run, newest first, numbered as nights. */
export function runsView(store: RunStore, now: Date): { runs: RunLine[] } {
  const runs = store.lifecycle.runs();
  return { runs: runs.map((r, i) => runLine(store, r, runs.length - i, now)) };
}

export async function tonightView(store: RunStore, cfg: ControlConfig, apply: ApplyNowConfig | null, now: Date): Promise<TonightView> {
  const runs = store.lifecycle.runs();
  const latest = runs[0];
  const schedule = readSchedule(cfg.launchAgents);
  let capacity = 15;
  try {
    capacity = loadSearch(cfg.searchPath).batchSize;
  } catch {
    // An unreadable search.yml shows on Settings; Tonight keeps the default.
  }
  const slots = latest
    ? store
        .jobs.inRun(latest.id)
        .filter((j) => SELECTED.has(j.state))
        .map((j) => ({ id: j.id, company: j.company, title: j.title, state: j.state, updatedAt: j.updatedAt }))
    : [];
  return {
    run: latest ? runLine(store, latest, runs.length, now) : null,
    capacity,
    slots,
    schedule,
    nextAt: schedule ? nextOccurrence(schedule.time, now, schedule.days).toISOString() : null,
    canStart: startable(store, apply, now),
    applyNow: applyNowState(store, apply, () => now),
    preparing: preparingRun(apply),
    agent: chosen(cfg),
    boards: boardLines(cfg, now),
  };
}

function boardLines(cfg: ControlConfig, now: Date): BoardSessionLine[] {
  let sites: string[] = [];
  try {
    sites = loadBoards(cfg.searchPath).sites;
  } catch {
    return [];
  }
  const sessions = readSessions(cfg.env["AUTOPILOT_BOARD_SESSIONS"] ?? resolve("runs", "board-sessions.json"));
  return sites.map((site) => {
    const r = sessions[site as keyof typeof sessions];
    return { site, status: r?.status ?? null, checkedAt: r?.checkedAt ?? null, stale: r ? sessionAgeHours(r, now) > SESSION_FRESH_HOURS : false };
  });
}

function startable(store: RunStore, apply: ApplyNowConfig | null, now: Date): { ok: boolean; reason: string | null } {
  if (!apply) return { ok: false, reason: "Starting a run is not set up on this server." };
  if (applyNowState(store, apply, () => now).hermesRunning) return { ok: false, reason: `${agentName(apply)} is already working on a run.` };
  const run = store.latestRun();
  if (run?.status === "running") return { ok: false, reason: `Night ${store.lifecycle.runs().length} is running; stop it first.` };
  if (run?.status === "stopped") return { ok: false, reason: `Night ${store.lifecycle.runs().length} is stopped; resume or finish it first.` };
  return { ok: true, reason: null };
}

/** Starts a dry or live night through Hermes, as `scripts/otium.sh run` does. */
export function startRun(store: RunStore, apply: ApplyNowConfig | null, mode: unknown, now: Date): { mode: RunMode; pid: number } {
  if (mode !== "dry" && mode !== "live") throw new ReviewError(400, "mode is dry or live.");
  const can = startable(store, apply, now);
  if (!can.ok || !apply) throw new StateError(can.reason ?? "A run cannot be started now.");
  return { mode, pid: startHermes(apply, RUN_MESSAGES[mode], { refresh: true }) };
}
