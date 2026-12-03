// What Settings shows and saves, read from and written to the settings store: the search and
// pipeline values, and the model and mailbox. Secrets are shown only as stored or missing.

import { modelEnv, modelNames } from "../config/model-env.ts";
import { mailProvider } from "../cli/context.ts";
import { contextWarning, isLocalEndpoint, localContext } from "../cli/probes.ts";
import { loadBoards } from "../boards/config.ts";
import { SITES } from "../boards/sites.ts";
import { loadSearch } from "../discovery/search.ts";
import { SettingsError } from "../settings/store.ts";
import { formatMinutes, loadPipelineConfig } from "../pacing/config.ts";
import { isSilent } from "./quiet.ts";
import { ReviewError } from "./error.ts";
import { errorMessage } from "../util/error.ts";
import { settingsEnv, type ControlConfig } from "./control-config.ts";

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
}

/**
 * Whether the model endpoint is a local server (Ollama, llama.cpp) running with too small a
 * context for a night: the same check init and doctor make, asked of the server now. Null when
 * the endpoint is not local, the server does not answer, or the context is large enough.
 */
export async function modelContext(cfg: ControlConfig, fetcher: typeof fetch = fetch): Promise<{ warning: string | null }> {
  const env = settingsEnv(cfg);
  const api = modelEnv(env, "API") ?? "";
  const model = modelNames(env, "MODELS")[0] ?? "";
  if (!api || !model || !isLocalEndpoint(api)) return { warning: null };
  return { warning: contextWarning(await localContext(fetcher, api, model), model) };
}

export function settingsView(cfg: ControlConfig): SettingsView {
  const env = settingsEnv(cfg);
  const { settings } = cfg;

  const search: SettingsView["search"] = {
    path: "settings",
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
    search.titles = { en: settings.get("search.titles.en") as string[], de: settings.get("search.titles.de") as string[] };
    search.exclusions = settings.get("search.exclusions") as string[];
    const loaded = loadSearch(settings);
    search.batchSize = loaded.batchSize;
    search.locations = { inside: loaded.insidePlaces, remoteOpenTo: loaded.remoteOpenTo };
    search.freshnessDays = loaded.freshnessDays;
    search.germanMaxLevel = loaded.germanMaxLevel;
    search.earlySelectScore = loaded.earlySelectScore;
    search.routeBoardJobs = loaded.routeBoardJobs;
    search.discoveryBudgetMinutes = loaded.discoveryBudgetMinutes;
    const boards = loadBoards(settings);
    const first = boards.searches[0];
    search.boards = { sites: boards.sites, keywords: boards.searches.map((b) => b.keywords), location: first?.location ?? "Deutschland", postedWithinDays: first?.postedWithinDays ?? 7 };
  } catch (error) {
    search.error = errorMessage(error);
  }

  const pipeline: SettingsView["pipeline"] = {
    path: "settings",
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
    const p = loadPipelineConfig(settings);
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
  };
}

/**
 * Saves the parts of the settings the body carries (the old form's fields, one setting each) as
 * one edit: either every value is accepted or none is saved.
 */
export function saveSettings(cfg: ControlConfig, body: Record<string, unknown>): SettingsView {
  const set: Record<string, unknown> = {};
  const search = body["search"] as Record<string, unknown> | undefined;
  if (search) {
    const titles = search["titles"] as Record<string, unknown> | undefined;
    if (titles) for (const lang of ["en", "de"] as const) if (titles[lang] !== undefined) set[`search.titles.${lang}`] = titles[lang];
    const map: [string, unknown][] = [
      ["search.exclusions", search["exclusions"]],
      ["search.batch_size", search["batchSize"]],
      ["search.freshness_days", search["freshnessDays"]],
      ["search.german.max_level", search["germanMaxLevel"]],
      ["search.early_select_score", search["earlySelectScore"]],
      ["search.route_board_jobs", search["routeBoardJobs"]],
      ["search.discovery_budget_minutes", search["discoveryBudgetMinutes"]],
    ];
    const locations = search["locations"] as Record<string, unknown> | undefined;
    if (locations) map.push(["search.locations.inside", locations["inside"]], ["search.locations.remote_open_to", locations["remoteOpenTo"]]);
    const boards = search["boards"] as Record<string, unknown> | undefined;
    if (boards) map.push(["search.job_boards.sites", boards["sites"]], ["search.job_boards.keywords", boards["keywords"]], ["search.job_boards.location", boards["location"]], ["search.job_boards.posted_within_days", boards["postedWithinDays"]]);
    for (const [key, value] of map) if (value !== undefined) set[key] = value;
  }
  const pipeline = body["pipeline"] as Record<string, unknown> | undefined;
  if (pipeline) {
    const pacing = pipeline["pacing"] as Record<string, unknown> | undefined;
    const map: [string, unknown][] = [["pipeline.timezone", pipeline["timezone"]], ["pipeline.max_rounds", pipeline["maxRounds"]]];
    if (pacing) map.push(["pipeline.pacing.min_gap_seconds", pacing["minGapSeconds"]], ["pipeline.pacing.max_gap_seconds", pacing["maxGapSeconds"]]);
    const caps = pipeline["caps"] as Record<string, Record<string, unknown>> | undefined;
    if (caps) {
      for (const [site, c] of Object.entries(caps)) {
        if (!(SITES as readonly string[]).includes(site)) throw new ReviewError(400, `Unknown job board: ${site}.`);
        for (const k of ["views", "searches", "applications"] as const) map.push([`pipeline.caps.${site}.${k}`, c[k]]);
      }
    }
    const notifications = pipeline["notifications"] as Record<string, unknown> | undefined;
    if (notifications) {
      map.push(["pipeline.notifications.silent", notifications["silent"]]);
      const hours = notifications["quietHours"] as Record<string, unknown> | undefined;
      if (hours) map.push(["pipeline.notifications.quiet_hours.enabled", hours["enabled"]], ["pipeline.notifications.quiet_hours.start", hours["start"]], ["pipeline.notifications.quiet_hours.end", hours["end"]]);
    }
    for (const [key, value] of map) if (value !== undefined) set[key] = value;
  }
  try {
    cfg.settings.apply({ set }, "dashboard");
  } catch (error) {
    if (error instanceof SettingsError) throw new ReviewError(400, error.message);
    throw error;
  }
  return settingsView(cfg);
}
