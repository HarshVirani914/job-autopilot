// The dashboard's control centre (v2 phase 4): what Tonight, History and Settings show, and
// what they change. Run control moved out of the shell: start a dry or live run, the daily
// schedule (a launchd job that scripts/autopilot.sh writes), and the settings that live in
// search.yml and pipeline.yml. Mail and model settings are shown, never edited here: they
// carry Keychain secrets, which `job-autopilot init mail` and `init model` handle.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { parseDocument, type Document } from "yaml";

import { hasModelChoice, MODEL_OPTIONS, modelProblem } from "../agents/models.ts";
import { findCommand, realPlatform } from "../agents/platform.ts";
import { loadBoards } from "../boards/config.ts";
import { readSessions, SESSION_FRESH_HOURS, sessionAgeHours } from "../boards/session.ts";
import { EnvFile } from "../cli/envfile.ts";
import { mailProvider } from "../cli/context.ts";
import { contextWarning, isLocalEndpoint, localContext } from "../cli/probes.ts";
import { loadSearch } from "../discovery/search.ts";
import { loadPipelineConfig } from "../pacing/config.ts";
import type { Phase } from "../pipeline/states.ts";
import { StateError, type Run, type RunStore, type RunUsage } from "../pipeline/store.ts";
import { agentName, applyNowState, preparingRun, startHermes, type ApplyNowConfig } from "./apply-now.ts";
import { AGENT_INFO, AGENT_KINDS, agentLabel, isAgentKind, type AgentKind } from "./agents.ts";
import { ReviewError } from "./morning.ts";

export interface ControlConfig {
  /** search.yml: titles and batch size. */
  searchPath: string;
  /** pipeline.yml: run window, caps, pacing, rounds. */
  pipelinePath: string;
  /** autopilot.env, read for the mail and model settings (the environment wins). */
  envFile: string;
  /** The environment the settings fall back to after autopilot.env. */
  env: Record<string, string | undefined>;
  /** Where the schedule's launchd job lives (~/Library/LaunchAgents). */
  launchAgents: string;
  /** Runs scripts/autopilot.sh with these arguments and waits; the seam tests replace. */
  launcher: (args: string[]) => Promise<{ status: number; output: string }>;
}

export type RunMode = "dry" | "live";

export interface Schedule {
  /** HH:MM, local time. */
  time: string;
  mode: RunMode;
}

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

/** The agent a start from the dashboard runs in. */
export interface ChosenAgent {
  kind: AgentKind;
  label: string;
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
  /** The job boards the night reads and what the login preflight last found (job-autopilot login). */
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

/** AUTOPILOT_AGENT and AUTOPILOT_AGENT_COMMAND: the environment wins over autopilot.env; Hermes unless set. */
export function chosenAgent(envFile: string, env: Record<string, string | undefined>): { kind: AgentKind; command: string; model: string; effort: string } {
  const file = new EnvFile(envFile).values();
  const pick = (key: string): string => env[key] || file[key] || "";
  const kind = pick("AUTOPILOT_AGENT") || "hermes";
  return { kind: isAgentKind(kind) ? kind : "hermes", command: pick("AUTOPILOT_AGENT_COMMAND"), model: pick("AUTOPILOT_AGENT_MODEL"), effort: pick("AUTOPILOT_AGENT_EFFORT") };
}

function agentsSeen(store: RunStore, runId: string): AgentSeen[] {
  return store.agents(runId).map((a) => ({ name: a.name, label: agentLabel(a.name), lastSeen: a.lastSeen, calls: a.calls }));
}

const RUN_MESSAGES: Record<RunMode, string> = { live: "Start a live run now.", dry: "Start a dry run now." };
const SELECTED = new Set(["selected", "drafting", "drafted", "released", "queued", "applying", "needs-you", "submitted", "failed"]);

export function stages(store: RunStore, run: Run, now: Date): Stage[] {
  const marks = store.runPhases(run.id);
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
  const counts: Record<string, number> = {};
  for (const j of store.jobs(run.id)) counts[j.state] = (counts[j.state] ?? 0) + 1;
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
    usage: store.usage(run.id),
    agents: agentsSeen(store, run.id),
  };
}

/** Every run, newest first, numbered as nights. */
export function runsView(store: RunStore, now: Date): { runs: RunLine[] } {
  const runs = store.runs();
  return { runs: runs.map((r, i) => runLine(store, r, runs.length - i, now)) };
}

export async function tonightView(store: RunStore, cfg: ControlConfig, apply: ApplyNowConfig | null, now: Date): Promise<TonightView> {
  const runs = store.runs();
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
        .jobs(latest.id)
        .filter((j) => SELECTED.has(j.state))
        .map((j) => ({ id: j.id, company: j.company, title: j.title, state: j.state, updatedAt: j.updatedAt }))
    : [];
  return {
    run: latest ? runLine(store, latest, runs.length, now) : null,
    capacity,
    slots,
    schedule,
    nextAt: schedule ? nextOccurrence(schedule.time, now).toISOString() : null,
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

/** The on-demand stack's kept pipeline token (runs/services/pipeline.token), as an absolute path, or null. Its contents are never read here. */
function tokenFile(env: Record<string, string | undefined>): string | null {
  const file = resolve(env["AUTOPILOT_SERVICES_DIR"] || "runs/services", "pipeline.token");
  return existsSync(file) ? file : null;
}

/** Whether `command` is found on the service's PATH or in the folders a login shell adds (src/agents/platform.ts). */
function onPath(command: string, env: Record<string, string | undefined>): boolean {
  return findCommand(realPlatform(env), command) !== null;
}

function chosen(cfg: ControlConfig): ChosenAgent {
  const kind = chosenAgent(cfg.envFile, cfg.env).kind;
  return { kind, label: AGENT_INFO[kind].label };
}

function startable(store: RunStore, apply: ApplyNowConfig | null, now: Date): { ok: boolean; reason: string | null } {
  if (!apply) return { ok: false, reason: "Starting a run is not set up on this server." };
  if (applyNowState(store, apply, () => now).hermesRunning) return { ok: false, reason: `${agentName(apply)} is already working on a run.` };
  const run = store.latestRun();
  if (run?.status === "running") return { ok: false, reason: `Night ${store.runs().length} is running; stop it first.` };
  if (run?.status === "stopped") return { ok: false, reason: `Night ${store.runs().length} is stopped; resume or finish it first.` };
  return { ok: true, reason: null };
}

/** Starts a dry or live night through Hermes, as `scripts/autopilot.sh run` does. */
export function startRun(store: RunStore, apply: ApplyNowConfig | null, mode: unknown, now: Date): { mode: RunMode; pid: number } {
  if (mode !== "dry" && mode !== "live") throw new ReviewError(400, "mode is dry or live.");
  const can = startable(store, apply, now);
  if (!can.ok || !apply) throw new StateError(can.reason ?? "A run cannot be started now.");
  return { mode, pid: startHermes(apply, RUN_MESSAGES[mode], { refresh: true }) };
}

// --- The daily schedule ----------------------------------------------------------------

const SCHEDULE_LABEL = "dev.job-autopilot.nightly";

export function readSchedule(launchAgents: string): Schedule | null {
  const file = join(launchAgents, `${SCHEDULE_LABEL}.plist`);
  if (!existsSync(file)) return null;
  const text = readFileSync(file, "utf8");
  const hour = /<key>Hour<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const minute = /<key>Minute<\/key><integer>(\d+)<\/integer>/.exec(text)?.[1];
  const mode = /<string>nightly<\/string><string>(dry|live)<\/string>/.exec(text)?.[1];
  if (hour === undefined || minute === undefined || !mode) return null;
  return { time: `${hour.padStart(2, "0")}:${minute.padStart(2, "0")}`, mode: mode as RunMode };
}

/** Sets the daily run (`{time, mode}`) or turns it off (`{off: true}`), through the launcher. */
export async function setSchedule(cfg: ControlConfig, body: Record<string, unknown>): Promise<{ schedule: Schedule | null; message: string }> {
  let args: string[];
  if (body["off"] === true) {
    args = ["schedule", "off"];
  } else {
    const { time, mode } = body;
    if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new ReviewError(400, "time is HH:MM.");
    if (mode !== "dry" && mode !== "live") throw new ReviewError(400, "mode is dry or live.");
    args = ["schedule", time, mode];
  }
  const out = await cfg.launcher(args);
  if (out.status !== 0) throw new ReviewError(500, out.output.trim() || "The schedule could not be changed.");
  return { schedule: readSchedule(cfg.launchAgents), message: out.output.trim() };
}

/** The next moment the clock shows `time` (HH:MM, local), today or tomorrow. */
export function nextOccurrence(time: string, now: Date): Date {
  const [h, m] = time.split(":").map(Number) as [number, number];
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

// --- Settings ----------------------------------------------------------------------------

export interface SettingsView {
  search: { path: string; titles: { en: string[]; de: string[] }; batchSize: number | null; error: string | null };
  pipeline: {
    path: string;
    runWindow: { enabled: boolean; start: string; end: string };
    pacing: { minGapSeconds: number; maxGapSeconds: number };
    caps: Record<string, { views: number | null; applications: number | null }>;
    maxRounds: number;
    error: string | null;
  };
  mail: { provider: string; address: string | null };
  model: { api: string | null; models: string[]; visionModels: string[] };
  agent: {
    /** The agent Start, Resume and Apply now run in. */
    kind: AgentKind;
    label: string;
    /** Every agent a start can run in, with whether its command is on this Mac's PATH. */
    choices: { kind: AgentKind; label: string; note: string; installed: boolean }[];
    /** Whether the stack gave this server the pipeline's address and token, which every agent but Hermes needs. */
    connected: boolean;
    /** For connecting an agent's own app: the two MCP servers, and the file that keeps a token that lasts (on-demand stack), if any. */
    pipelineUrl: string | null;
    browserUrl: string | null;
    tokenFile: string | null;
    /** The user's model and effort for Claude Code or Codex (empty: the agent's own default). */
    model: string;
    effort: string;
    /** What that agent offers; null for the others, whose model comes from elsewhere. */
    options: { models: string[]; efforts: string[] } | null;
  };
}

const hhmm = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * Whether the model endpoint is a local server (Ollama, llama.cpp) running with too small a
 * context for a night: the same check init and doctor make, asked of the server now. Null when
 * the endpoint is not local, the server does not answer, or the context is large enough.
 */
export async function modelContext(cfg: ControlConfig, fetcher: typeof fetch = fetch): Promise<{ warning: string | null }> {
  const env = { ...new EnvFile(cfg.envFile).values(), ...defined(cfg.env) };
  const api = env["AUTOPILOT_LISA_API"] ?? "";
  const model = (env["AUTOPILOT_LISA_MODELS"] ?? "").split(",")[0]?.trim() ?? "";
  if (!api || !model || !isLocalEndpoint(api)) return { warning: null };
  return { warning: contextWarning(await localContext(fetcher, api, model), model) };
}

export function settingsView(cfg: ControlConfig): SettingsView {
  const env = { ...new EnvFile(cfg.envFile).values(), ...defined(cfg.env) };
  const list = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

  const search: SettingsView["search"] = { path: cfg.searchPath, titles: { en: [], de: [] }, batchSize: null, error: null };
  try {
    const doc = readDoc(cfg.searchPath);
    const titles = (doc.toJS() as { titles?: { en?: string[]; de?: string[] } }).titles;
    search.titles = { en: titles?.en ?? [], de: titles?.de ?? [] };
    search.batchSize = loadSearch(cfg.searchPath).batchSize;
  } catch (error) {
    search.error = message(error);
  }

  const pipeline: SettingsView["pipeline"] = {
    path: cfg.pipelinePath,
    runWindow: { enabled: false, start: "22:00", end: "07:00" },
    pacing: { minGapSeconds: 0, maxGapSeconds: 0 },
    caps: {},
    maxRounds: 0,
    error: null,
  };
  let address: string | null = null;
  try {
    const p = loadPipelineConfig(cfg.pipelinePath);
    pipeline.runWindow = { enabled: p.runWindow.enabled, start: hhmm(p.runWindow.start), end: hhmm(p.runWindow.end) };
    pipeline.pacing = { minGapSeconds: p.minGapSeconds, maxGapSeconds: p.maxGapSeconds };
    pipeline.caps = Object.fromEntries(Object.entries(p.caps).map(([site, c]) => [site, { views: c.view, applications: c.apply }]));
    pipeline.maxRounds = p.maxRounds;
    address = p.accounts.address || null;
  } catch (error) {
    pipeline.error = message(error);
  }

  return {
    search,
    pipeline,
    mail: { provider: mailProvider(env), address },
    model: { api: env["AUTOPILOT_LISA_API"] || null, models: list(env["AUTOPILOT_LISA_MODELS"]), visionModels: list(env["AUTOPILOT_LISA_VISION_MODELS"]) },
    agent: {
      ...chosen(cfg),
      // The user's model and effort for Claude Code or Codex (empty: the agent's own default), and what that agent offers; options is null for the others.
      model: chosenAgent(cfg.envFile, cfg.env).model,
      effort: chosenAgent(cfg.envFile, cfg.env).effort,
      options: hasModelChoice(chosen(cfg).kind) ? MODEL_OPTIONS[chosen(cfg).kind as "claude" | "codex"] : null,
      choices: AGENT_KINDS.map((kind) => ({ kind, label: AGENT_INFO[kind].label, note: AGENT_INFO[kind].note, installed: onPath(AGENT_INFO[kind].command, env) })),
      connected: Boolean(env["AUTOPILOT_PIPELINE_MCP_URL"] && env["PLAYWRIGHT_MCP_URL"]),
      pipelineUrl: env["AUTOPILOT_PIPELINE_MCP_URL"] || null,
      browserUrl: env["PLAYWRIGHT_MCP_URL"] || null,
      tokenFile: tokenFile(env),
    },
  };
}

/**
 * Saves the parts of the settings the body carries: titles and batch size into search.yml;
 * run window, pacing, application caps and rounds into pipeline.yml. Comments stay. A file is
 * replaced only once its new version loads as the pipeline would load it.
 */
export function saveSettings(cfg: ControlConfig, body: Record<string, unknown>): SettingsView {
  if (body["agent"] !== undefined) {
    if (!isAgentKind(body["agent"])) throw new ReviewError(400, `agent is one of ${AGENT_KINDS.join(", ")}.`);
    const file = new EnvFile(cfg.envFile);
    file.set("AUTOPILOT_AGENT", body["agent"]);
    file.save();
  }
  if (body["agentModel"] !== undefined || body["agentEffort"] !== undefined) {
    const kind = chosenAgent(cfg.envFile, cfg.env).kind;
    if (!hasModelChoice(kind)) throw new ReviewError(400, `${AGENT_INFO[kind].label} takes its model from its own settings.`);
    const now = chosenAgent(cfg.envFile, cfg.env);
    const model = body["agentModel"] === undefined ? now.model : String(body["agentModel"]).trim();
    const effort = body["agentEffort"] === undefined ? now.effort : String(body["agentEffort"]).trim();
    const problem = modelProblem(kind, model, effort);
    if (problem) throw new ReviewError(400, problem);
    const file = new EnvFile(cfg.envFile);
    for (const [key, value] of [["AUTOPILOT_AGENT_MODEL", model], ["AUTOPILOT_AGENT_EFFORT", effort]] as const) value ? file.set(key, value) : file.unset(key);
    file.save();
  }
  const search = body["search"] as Record<string, unknown> | undefined;
  if (search) {
    const doc = readDoc(cfg.searchPath);
    const titles = search["titles"] as Record<string, unknown> | undefined;
    if (titles) {
      for (const lang of ["en", "de"] as const) {
        if (titles[lang] === undefined) continue;
        doc.setIn(["titles", lang], terms(titles[lang], `titles.${lang}`));
      }
    }
    if (search["batchSize"] !== undefined) doc.set("batch_size", int(search["batchSize"], "batch size", 1, 100));
    replaceChecked(cfg.searchPath, doc, (path) => void loadSearch(path));
  }
  const pipeline = body["pipeline"] as Record<string, unknown> | undefined;
  if (pipeline) {
    const doc = readDoc(cfg.pipelinePath);
    const win = pipeline["runWindow"] as Record<string, unknown> | undefined;
    if (win) {
      if (win["enabled"] !== undefined) doc.setIn(["run_window", "enabled"], win["enabled"] === true);
      for (const k of ["start", "end"] as const) {
        if (win[k] === undefined) continue;
        if (typeof win[k] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(win[k])) throw new ReviewError(400, `run window ${k} is HH:MM.`);
        doc.setIn(["run_window", k], win[k]);
      }
    }
    const pacing = pipeline["pacing"] as Record<string, unknown> | undefined;
    if (pacing) {
      if (pacing["minGapSeconds"] !== undefined) doc.setIn(["pacing", "min_gap_seconds"], int(pacing["minGapSeconds"], "shortest gap", 0, 3600));
      if (pacing["maxGapSeconds"] !== undefined) doc.setIn(["pacing", "max_gap_seconds"], int(pacing["maxGapSeconds"], "longest gap", 0, 3600));
    }
    const caps = pipeline["caps"] as Record<string, Record<string, unknown>> | undefined;
    if (caps) {
      for (const [site, c] of Object.entries(caps)) {
        for (const k of ["views", "applications"] as const) {
          if (c[k] === undefined) continue;
          doc.setIn(["caps", site, k], c[k] === null ? null : int(c[k], `${site} ${k}`, 0, 1000));
        }
      }
    }
    if (pipeline["maxRounds"] !== undefined) doc.set("max_rounds", int(pipeline["maxRounds"], "rounds", 1, 20));
    replaceChecked(cfg.pipelinePath, doc, (path) => void loadPipelineConfig(path));
  }
  return settingsView(cfg);
}

function readDoc(path: string): Document {
  if (!existsSync(path)) throw new ReviewError(404, `No file at ${path}.`);
  return parseDocument(readFileSync(path, "utf8"));
}

/** Writes `doc` beside `path`, loads it with `check`, and only then puts it in place. */
function replaceChecked(path: string, doc: Document, check: (path: string) => void): void {
  const next = `${path}.next`;
  writeFileSync(next, doc.toString({ lineWidth: 0 }));
  try {
    check(next);
  } catch (error) {
    writeFileSync(next, "");
    throw new ReviewError(400, message(error).replaceAll(next, path));
  }
  renameSync(next, path);
}

function terms(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new ReviewError(400, `${name} is a list of text.`);
  return [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))];
}

function int(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new ReviewError(400, `${name} is a whole number from ${min} to ${max}.`);
  return value;
}

function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== ""));
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
