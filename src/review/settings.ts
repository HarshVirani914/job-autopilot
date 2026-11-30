// What Settings shows and saves: search.yml and pipeline.yml values, and the agent and model choices.
// Mail and model secrets are shown, never edited here: `otium init mail` and `init model` handle them.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseDocument, type Document } from "yaml";
import { hasModelChoice, MODEL_OPTIONS, modelProblem } from "../agents/models.ts";
import { findCommand, realPlatform } from "../agents/platform.ts";
import { modelEnv, modelNames } from "../config/model-env.ts";
import { EnvFile } from "../cli/envfile.ts";
import { mailProvider } from "../cli/context.ts";
import { contextWarning, isLocalEndpoint, localContext } from "../cli/probes.ts";
import { loadBoards } from "../boards/config.ts";
import { SITES } from "../boards/sites.ts";
import { GERMAN_LEVELS, loadSearch } from "../discovery/search.ts";
import { writeFileAtomic } from "../files/atomic.ts";
import { formatMinutes, loadPipelineConfig } from "../pacing/config.ts";
import { isSilent } from "./quiet.ts";
import { AGENT_INFO, AGENT_KINDS, isAgentKind, type AgentKind } from "./agents.ts";
import { ReviewError } from "./morning.ts";
import { errorMessage } from "../util/error.ts";
import { chosen, chosenAgent, defined, type ControlConfig } from "./control-config.ts";

/** The on-demand stack's kept pipeline token (runs/services/pipeline.token), as an absolute path, or null. Its contents are never read here. */
function tokenFile(env: Record<string, string | undefined>): string | null {
  const file = resolve(env["AUTOPILOT_SERVICES_DIR"] || "runs/services", "pipeline.token");
  return existsSync(file) ? file : null;
}

/** Whether `command` is found on the service's PATH or in the folders a login shell adds (src/agents/platform.ts). */
function onPath(command: string, env: Record<string, string | undefined>): boolean {
  return findCommand(realPlatform(env), command) !== null;
}

export interface SettingsView {
  search: {
    path: string;
    titles: { en: string[]; de: string[] };
    exclusions: string[];
    /** Where a job may be: places inside the search area, and regions a remote job may be open to. */
    locations: { inside: string[]; remoteOpenTo: string[] };
    freshnessDays: number | null;
    germanMaxLevel: string | null;
    batchSize: number | null;
    /** A job scoring at least this is selected while discovery still reads; null selects only at the end. */
    earlySelectScore: number | null;
    routeBoardJobs: boolean;
    discoveryBudgetMinutes: number | null;
    /** The job boards the logged-in browser reads, and the searches run on each. */
    boards: { sites: string[]; keywords: string[]; location: string; postedWithinDays: number };
    error: string | null;
  };
  pipeline: {
    path: string;
    pacing: { minGapSeconds: number; maxGapSeconds: number };
    caps: Record<string, { views: number | null; searches: number | null; applications: number | null }>;
    maxRounds: number;
    timezone: string;
    /** Silent mode: nothing notifies the user while `silent` is on or inside the quiet hours. */
    notifications: { silent: boolean; quietHours: { enabled: boolean; start: string; end: string }; silentNow: boolean };
    error: string | null;
  };
  mail: { provider: string; address: string | null; reserve: string | null; imapHost: string | null; imapUser: string | null; imapPort: number; mailflareUrl: string | null };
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

/**
 * Whether the model endpoint is a local server (Ollama, llama.cpp) running with too small a
 * context for a night: the same check init and doctor make, asked of the server now. Null when
 * the endpoint is not local, the server does not answer, or the context is large enough.
 */
export async function modelContext(cfg: ControlConfig, fetcher: typeof fetch = fetch): Promise<{ warning: string | null }> {
  const env = { ...new EnvFile(cfg.envFile).values(), ...defined(cfg.env) };
  const api = modelEnv(env, "API") ?? "";
  const model = modelNames(env, "MODELS")[0] ?? "";
  if (!api || !model || !isLocalEndpoint(api)) return { warning: null };
  return { warning: contextWarning(await localContext(fetcher, api, model), model) };
}

export function settingsView(cfg: ControlConfig): SettingsView {
  const env = { ...new EnvFile(cfg.envFile).values(), ...defined(cfg.env) };

  const search: SettingsView["search"] = {
    path: cfg.searchPath,
    titles: { en: [], de: [] },
    exclusions: [],
    locations: { inside: [], remoteOpenTo: [] },
    freshnessDays: null,
    germanMaxLevel: null,
    batchSize: null,
    earlySelectScore: null,
    routeBoardJobs: false,
    discoveryBudgetMinutes: null,
    boards: { sites: [], keywords: [], location: "Deutschland", postedWithinDays: 7 },
    error: null,
  };
  try {
    const doc = readDoc(cfg.searchPath);
    const parsed = doc.toJS() as { titles?: { en?: string[]; de?: string[] }; exclusions?: string[] };
    search.titles = { en: parsed.titles?.en ?? [], de: parsed.titles?.de ?? [] };
    search.exclusions = parsed.exclusions ?? [];
    const loaded = loadSearch(cfg.searchPath);
    search.batchSize = loaded.batchSize;
    search.locations = { inside: loaded.insidePlaces, remoteOpenTo: loaded.remoteOpenTo };
    search.freshnessDays = loaded.freshnessDays;
    search.germanMaxLevel = loaded.germanMaxLevel;
    search.earlySelectScore = loaded.earlySelectScore;
    search.routeBoardJobs = loaded.routeBoardJobs;
    search.discoveryBudgetMinutes = loaded.discoveryBudgetMinutes;
    const boards = loadBoards(cfg.searchPath);
    const first = boards.searches[0];
    search.boards = { sites: boards.sites, keywords: boards.searches.map((b) => b.keywords), location: first?.location ?? "Deutschland", postedWithinDays: first?.postedWithinDays ?? 7 };
  } catch (error) {
    search.error = errorMessage(error);
  }

  const pipeline: SettingsView["pipeline"] = {
    path: cfg.pipelinePath,
    pacing: { minGapSeconds: 0, maxGapSeconds: 0 },
    caps: {},
    maxRounds: 0,
    timezone: "",
    notifications: { silent: false, quietHours: { enabled: false, start: "23:00", end: "08:00" }, silentNow: false },
    error: null,
  };
  let address: string | null = null;
  let reserve: string | null = null;
  try {
    const p = loadPipelineConfig(cfg.pipelinePath);
    pipeline.pacing = { minGapSeconds: p.minGapSeconds, maxGapSeconds: p.maxGapSeconds };
    pipeline.caps = Object.fromEntries(Object.entries(p.caps).map(([site, c]) => [site, { views: c.view, searches: c.search, applications: c.apply }]));
    pipeline.maxRounds = p.maxRounds;
    pipeline.notifications = {
      silent: p.notifications.silent,
      quietHours: { enabled: p.notifications.quietHours.enabled, start: formatMinutes(p.notifications.quietHours.start), end: formatMinutes(p.notifications.quietHours.end) },
      silentNow: isSilent(p, new Date()),
    };
    address = p.accounts.address || null;
    reserve = p.accounts.reserve;
    pipeline.timezone = p.timezone;
  } catch (error) {
    pipeline.error = errorMessage(error);
  }

  return {
    search,
    pipeline,
    mail: {
      provider: mailProvider(env),
      address,
      reserve,
      imapHost: env["AUTOPILOT_IMAP_HOST"] || null,
      imapUser: env["AUTOPILOT_IMAP_USER"] || null,
      imapPort: Number(env["AUTOPILOT_IMAP_PORT"]) || 993,
      mailflareUrl: env["MAILFLARE_MCP_URL"] || null,
    },
    model: { api: modelEnv(env, "API") ?? null, models: modelNames(env, "MODELS"), visionModels: modelNames(env, "VISION_MODELS") },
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
 * Saves the parts of the settings the body carries: titles, places, freshness, German level, selection and the job boards into search.yml;
 * time zone, pacing, application caps and rounds into pipeline.yml. Comments stay. A file is
 * replaced only once its new version loads as the pipeline would load it.
 */
export function saveSettings(cfg: ControlConfig, body: Record<string, unknown>): SettingsView {
  if (body["agent"] !== undefined) {
    if (!isAgentKind(body["agent"])) throw new ReviewError(400, `agent is one of ${AGENT_KINDS.join(", ")}.`);
    const file = new EnvFile(cfg.envFile, cfg.env);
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
    const file = new EnvFile(cfg.envFile, cfg.env);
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
    if (search["exclusions"] !== undefined) doc.setIn(["exclusions"], terms(search["exclusions"], "exclusions"));
    if (search["batchSize"] !== undefined) doc.set("batch_size", int(search["batchSize"], "batch size", 1, 100));
    const locations = search["locations"] as Record<string, unknown> | undefined;
    if (locations) {
      if (locations["inside"] !== undefined) {
        const inside = terms(locations["inside"], "locations.inside");
        if (inside.length === 0) throw new ReviewError(400, "locations.inside needs at least one place.");
        doc.setIn(["locations", "inside"], inside);
      }
      if (locations["remoteOpenTo"] !== undefined) doc.setIn(["locations", "remote_open_to"], terms(locations["remoteOpenTo"], "locations.remoteOpenTo"));
    }
    if (search["freshnessDays"] !== undefined) doc.set("freshness_days", int(search["freshnessDays"], "freshness", 1, 365));
    if (search["germanMaxLevel"] !== undefined) {
      if (typeof search["germanMaxLevel"] !== "string" || !(GERMAN_LEVELS as readonly string[]).includes(search["germanMaxLevel"])) throw new ReviewError(400, `German level is one of ${GERMAN_LEVELS.join(", ")}.`);
      doc.setIn(["german", "max_level"], search["germanMaxLevel"]);
    }
    if (search["earlySelectScore"] !== undefined) {
      const score = search["earlySelectScore"];
      if (score === null) doc.delete("early_select_score");
      else if (typeof score !== "number" || score < 0 || score > 1) throw new ReviewError(400, "early select score is a number from 0 to 1, or off.");
      else doc.set("early_select_score", score);
    }
    if (search["routeBoardJobs"] !== undefined) {
      if (typeof search["routeBoardJobs"] !== "boolean") throw new ReviewError(400, "route board jobs is on or off.");
      doc.set("route_board_jobs", search["routeBoardJobs"]);
    }
    if (search["discoveryBudgetMinutes"] !== undefined) doc.set("discovery_budget_minutes", int(search["discoveryBudgetMinutes"], "discovery budget", 1, 600));
    const boards = search["boards"] as Record<string, unknown> | undefined;
    if (boards) {
      if (boards["sites"] !== undefined) {
        const sites = terms(boards["sites"], "boards.sites");
        const unknown = sites.filter((s) => !(SITES as readonly string[]).includes(s));
        if (unknown.length > 0) throw new ReviewError(400, `Unknown job board: ${unknown.join(", ")}. The boards are ${SITES.join(", ")}.`);
        doc.setIn(["job_boards", "sites"], sites);
      }
      if (boards["keywords"] !== undefined) {
        const keywords = terms(boards["keywords"], "boards.keywords");
        if (keywords.length === 0) throw new ReviewError(400, "The job boards need at least one search.");
        doc.setIn(["job_boards", "keywords"], keywords);
      }
      if (boards["location"] !== undefined) {
        if (typeof boards["location"] !== "string" || !boards["location"].trim()) throw new ReviewError(400, "boards.location is a place such as Deutschland.");
        doc.setIn(["job_boards", "location"], boards["location"].trim());
      }
      if (boards["postedWithinDays"] !== undefined) doc.setIn(["job_boards", "posted_within_days"], int(boards["postedWithinDays"], "posted within", 1, 30));
    }
    replaceChecked(cfg.searchPath, doc, (path) => void loadSearch(path));
  }
  const pipeline = body["pipeline"] as Record<string, unknown> | undefined;
  if (pipeline) {
    const doc = readDoc(cfg.pipelinePath);
    const pacing = pipeline["pacing"] as Record<string, unknown> | undefined;
    if (pacing) {
      if (pacing["minGapSeconds"] !== undefined) doc.setIn(["pacing", "min_gap_seconds"], int(pacing["minGapSeconds"], "shortest gap", 0, 3600));
      if (pacing["maxGapSeconds"] !== undefined) doc.setIn(["pacing", "max_gap_seconds"], int(pacing["maxGapSeconds"], "longest gap", 0, 3600));
    }
    const caps = pipeline["caps"] as Record<string, Record<string, unknown>> | undefined;
    if (caps) {
      for (const [site, c] of Object.entries(caps)) {
        if (!(SITES as readonly string[]).includes(site)) throw new ReviewError(400, `Unknown job board: ${site}.`);
        for (const k of ["views", "searches", "applications"] as const) {
          if (c[k] === undefined) continue;
          doc.setIn(["caps", site, k], c[k] === null ? null : int(c[k], `${site} ${k}`, 0, 1000));
        }
      }
    }
    if (pipeline["timezone"] !== undefined) {
      if (typeof pipeline["timezone"] !== "string" || !pipeline["timezone"].trim()) throw new ReviewError(400, "timezone is a name such as Europe/Berlin.");
      doc.set("timezone", pipeline["timezone"].trim());
    }
    const notifications = pipeline["notifications"] as Record<string, unknown> | undefined;
    if (notifications) {
      if (notifications["silent"] !== undefined) {
        if (typeof notifications["silent"] !== "boolean") throw new ReviewError(400, "silent is on or off.");
        doc.setIn(["notifications", "silent"], notifications["silent"]);
      }
      const hours = notifications["quietHours"] as Record<string, unknown> | undefined;
      if (hours) {
        if (hours["enabled"] !== undefined) doc.setIn(["notifications", "quiet_hours", "enabled"], hours["enabled"] === true);
        for (const k of ["start", "end"] as const) {
          if (hours[k] === undefined) continue;
          if (typeof hours[k] !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(hours[k])) throw new ReviewError(400, `quiet hours ${k} is HH:MM.`);
          doc.setIn(["notifications", "quiet_hours", k], hours[k]);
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
  writeFileAtomic(path, doc.toString({ lineWidth: 0 }), {
    check: (temp) => {
      try {
        check(temp);
      } catch (error) {
        throw new ReviewError(400, errorMessage(error).replaceAll(temp, path));
      }
    },
  });
}

function terms(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) throw new ReviewError(400, `${name} is a list of text.`);
  return [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))];
}

function int(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new ReviewError(400, `${name} is a whole number from ${min} to ${max}.`);
  return value;
}
