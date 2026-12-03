// Every setting Otium keeps in its settings store: its key, where it sits in the document the
// loaders read, its kind (what the dashboard shows and what is accepted), default, topic and
// whether changing it needs a restart. Owns the list and the value checks of one setting; the
// checks across a whole document stay in the loaders (search.ts, pacing/config.ts, registry.ts).

import { MODEL_OPTIONS, modelProblem, type ModelAgent } from "../agents/models.ts";
import { SITES } from "../boards/sites.ts";
import { DEFAULT_LIMITS } from "../discovery/limiter.ts";
import { GERMAN_LEVELS } from "../discovery/search.ts";
import { DEFAULT_PIPELINE_CONFIG, SWITCHES } from "../pacing/config.ts";
import { AGENT_KINDS } from "../review/agents.ts";
import type { DocumentName } from "./source.ts";

export type Kind =
  | { type: "terms" }
  | { type: "int"; min?: number; max?: number; nullable?: boolean }
  | { type: "number"; min?: number; max?: number; nullable?: boolean }
  | { type: "bool" }
  | { type: "text"; placeholder?: string }
  | { type: "email"; nullable?: boolean }
  | { type: "choice"; options: readonly string[] }
  | { type: "clock" }
  | { type: "json" };

/** The topics the dashboard groups settings by, in the order it shows them. */
export const TOPICS = [
  "What to look for",
  "Places and language",
  "Job boards",
  "Company boards",
  "Scoring and selection",
  "Dealbreakers and match",
  "Discovery limits",
  "A run",
  "Gate",
  "Caps and pacing",
  "Notifications",
  "Portal accounts",
  "Agent",
  "Model",
  "Mailbox",
] as const;
export type Topic = (typeof TOPICS)[number];

export interface SettingDef {
  /** `search.titles.en`, `pipeline.caps.linkedin.views`, `model.api`: unique, what the CLI and the agent tools say. */
  key: string;
  /** The document of the YAML shape the loaders read, or `env` for a value the launcher gives the services as an environment variable. */
  document: DocumentName | "env";
  /** Where the value sits in its document. Empty for `env`. */
  path: string[];
  /** The environment variable a value of the `env` document is exported as. */
  env?: string;
  kind: Kind;
  default: unknown;
  topic: Topic;
  label: string;
  help: string;
  /** Changing it only reaches what is already running after the stack is restarted. */
  restart?: boolean;
  /** A null value means the key is left out of the document (the loader's own absence), not "no cap". */
  absentWhenNull?: boolean;
  /** Only the terminal changes it: the dashboard's generic routes refuse it (it names a program to run). */
  cliOnly?: boolean;
  /** Reads a value kept or given in an earlier form of this setting as one of today's. */
  upgrade?: (value: unknown) => unknown;
  /** The Keychain secret bound to this value: a new value means the secret was saved for another server and is forgotten. */
  secretOf?: "model-key" | "imap-password" | "mailflare-key";
  /** A problem with the value, given what is set around it; null when fine. Runs after the kind's own check. */
  check?: (value: unknown, get: (key: string) => unknown) => string | null;
}

const doc = (document: DocumentName, path: string, kind: Kind, topic: Topic, label: string, help: string, def: unknown, more: Partial<SettingDef> = {}): SettingDef => ({
  key: `${document}.${path}`,
  document,
  path: path.split("."),
  kind,
  default: def,
  topic,
  label,
  help,
  ...more,
});

const env = (key: string, envName: string, kind: Kind, topic: Topic, label: string, help: string, def: unknown, more: Partial<SettingDef> = {}): SettingDef => ({
  key,
  document: "env",
  path: [],
  env: envName,
  kind,
  default: def,
  topic,
  label,
  help,
  restart: true,
  ...more,
});

const gate = (name: string, label: string, help: string, def: string, more: Partial<SettingDef> = {}): SettingDef =>
  doc("pipeline", `approval.${name}`, { type: "choice", options: SWITCHES }, "Gate", label, `${help} apply: goes on; ask: waits for your yes; never: Otium never applies, it is yours.`, def, more);

const capHelp = (what: string, site: string): string => `The most ${what} on ${site} in any 24 hours. Empty means no cap.`;
const capLabels = { views: ["job pages", "Job pages"], searches: ["search pages", "Search pages"], applications: ["applications", "Applications"] } as const;

const caps: SettingDef[] = SITES.flatMap((site) =>
  (["views", "searches", "applications"] as const).map((what) =>
    doc("pipeline", `caps.${site}.${what}`, { type: "int", min: 0, max: 1000, nullable: true }, "Caps and pacing", `${site}: ${capLabels[what][1].toLowerCase()}`, capHelp(capLabels[what][0], site), DEFAULT_PIPELINE_CONFIG.caps[site][what === "views" ? "view" : what === "searches" ? "search" : "apply"]),
  ),
);

const limits = DEFAULT_LIMITS;
const rate = (field: string, label: string, help: string, kind: Kind, def: unknown): SettingDef => doc("search", `rate_limit.${field}`, kind, "Discovery limits", label, help, def);

export const DEFINITIONS: readonly SettingDef[] = [
  doc("search", "titles.en", { type: "terms" }, "What to look for", "Titles and topics (English)", "A posting is kept only when its title names one of these. Each entry must start a word; entries of three letters or fewer must be the whole word.", []),
  doc("search", "titles.de", { type: "terms" }, "What to look for", "Titles and topics (German)", "The same for German postings. A German compound needs its own entry.", []),
  doc("search", "exclusions", { type: "terms" }, "What to look for", "Excluded words", "A posting whose title contains one of these as a whole word is dropped.", []),

  doc("search", "locations.inside", { type: "terms" }, "Places and language", "Places inside the search area", "A posting in one of these places is inside the search area; one tied to another place is dropped. At least one.", ["Germany", "Deutschland"]),
  doc("search", "locations.remote_open_to", { type: "terms" }, "Places and language", "Regions a remote job may be open to", "A remote role may name one of these and still pass.", ["EMEA", "Europe", "European Union", "EU", "DACH", "Worldwide", "Anywhere", "Global"]),
  doc("search", "freshness_days", { type: "int", min: 1, max: 3650 }, "Places and language", "Freshness (days)", "Postings older than this are dropped; younger ones score from 1 (today) to 0 (the window's end).", 30),
  doc("search", "german.max_level", { type: "choice", options: GERMAN_LEVELS }, "Places and language", "Highest German level a posting may ask for", "A posting asking for more is dropped (only when the requirement was read with confidence of at least 0.7).", "native"),

  doc("search", "job_boards.sites", { type: "terms" }, "Job boards", "Boards the browser reads", `Which of ${SITES.join(", ")} the logged-in browser reads. Each is read under its own caps.`, [...SITES]),
  doc("search", "job_boards.keywords", { type: "terms" }, "Job boards", "Searches", "What to search for on each board, one search per entry. Empty reads no board.", []),
  doc("search", "job_boards.location", { type: "text", placeholder: "Deutschland" }, "Job boards", "Place", "Where the boards search.", "Deutschland"),
  doc("search", "job_boards.posted_within_days", { type: "int", min: 1, max: 30 }, "Job boards", "Posted within (days)", "How old a posting may be on the boards.", 7),
  doc("search", "job_boards.searches", { type: "json" }, "Job boards", "Saved searches (new core)", "The searches the new core reads per portal: a list of { site, keywords, location, on }. Until set, every search above on every board. Edit them on the Sources page.", []),
  doc("search", "route_board_jobs", { type: "bool" }, "Job boards", "Follow board jobs to the employer", "Selection follows each top board job to its application form first, so only jobs that can be applied to are tailored.", false),

  doc("search", "sources", { type: "json" }, "Company boards", "Company boards", "The boards read when discovery is not given any: a list of { system, board, company? }.", []),
  doc("search", "bundesagentur.keywords", { type: "terms" }, "Company boards", "Bundesagentur searches", "What to search for at the Federal Employment Agency. A + or @ is not allowed.", []),
  doc("search", "bundesagentur.places", { type: "terms" }, "Company boards", "Bundesagentur places", "Each search also runs in each of these places.", []),
  doc("search", "bundesagentur.radius_km", { type: "int", min: 0, max: 200, nullable: true }, "Company boards", "Bundesagentur radius (km)", "How far around each place. Empty uses the service's own.", null, { absentWhenNull: true }),
  doc("search", "bundesagentur.germany_wide", { type: "bool" }, "Company boards", "Bundesagentur: all of Germany", "Also run each search across Germany.", false),
  doc("search", "bundesagentur.max_pages", { type: "int", min: 1, max: 1000 }, "Company boards", "Bundesagentur pages per search", "Result pages read per search at most.", 2),
  doc("search", "registry.prune_after", { type: "int", min: 1, max: 3650 }, "Company boards", "Prune a board after (days)", "Separate days a registry board must be not found in a row before it is dropped.", 3),
  doc("search", "registry.validate_limit", { type: "int", min: 1, max: 100000 }, "Company boards", "Boards validated per call", "Registry boards validate_registry reads per call when it is given no limit.", 50),
  doc("companies", "companies", { type: "json" }, "Company boards", "Companies added by hand", "A list of { system, board, company?, note? } read like any registry board.", []),

  ...(
    [
      ["work_permit", "work permit", "Reject a posting tied to a country outside the search area."],
      ["location", "place or relocation", "Reject a posting your profile's work mode or willingness to relocate rules out."],
      ["german", "German level", "Reject a posting that clearly asks for more German than your highest level."],
      ["enrolment", "enrolment", "Reject a student role that would run past the end of your enrolment."],
    ] as const
  ).map(([name, label, help]) => doc("search", `dealbreakers.${name}`, { type: "bool" }, "Dealbreakers and match", `Dealbreaker: ${label}`, help, true)),
  doc("search", "dealbreakers.max_hours", { type: "int", min: 1, max: 80, nullable: true }, "Dealbreakers and match", "Dealbreaker: most weekly hours", "Reject a posting that asks for more hours a week than this. Empty rejects none for its hours.", null, { absentWhenNull: true }),
  doc("search", "match.apply_from", { type: "int", min: 0, max: 100 }, "Dealbreakers and match", "Apply from this match (%)", "A tailored job matching at least this goes on without asking (new core).", 80),
  doc("search", "match.ask_from", { type: "int", min: 0, max: 100 }, "Dealbreakers and match", "Ask from this match (%)", "A job from here up to the apply band waits for your yes; below it, a job missing more must-haves than you tolerate is skipped (new core).", 60),
  doc("search", "match.gap_tolerance", { type: "int", min: 0, max: 100 }, "Dealbreakers and match", "Must-haves a job may miss", "A job missing more than this is never applied to without asking (new core).", 2),

  doc("search", "batch_size", { type: "int", min: 1, max: 1000 }, "Scoring and selection", "Jobs a run", "How many jobs a run selects, tailors and applies to.", 15),
  doc("search", "early_select_score", { type: "number", min: 0, max: 1, nullable: true }, "Scoring and selection", "Choose early at score", "A job scoring at least this is selected as soon as it is scored, while discovery still reads. Empty selects only at the end.", null, { absentWhenNull: true }),
  ...(
    [
      ["portals", "Job portals", 70],
      ["agency", "Agentur für Arbeit", 20],
      ["company_boards", "Company boards", 10],
    ] as const
  ).flatMap(([kind, label, share]) => [
    doc("search", `shares.${kind}`, { type: "int", min: 0, max: 100 }, "Scoring and selection", `Share of the batch: ${label}`, "Each kind of source fills its share of the batch with its best jobs first; slots it cannot fill go to the next best jobs. Only the kinds a run reads count.", share),
    doc("search", `budgets.${kind}`, { type: "int", min: 1, max: 100000, nullable: true }, "Scoring and selection", `Budget a run: ${label}`, "The most fresh postings a run takes from this kind. Empty has no limit.", null, { absentWhenNull: true }),
  ]),
  doc("search", "scoring.weights.must_haves", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Weight: must-haves", "The four weights must add up to 1.", 0.5),
  doc("search", "scoring.weights.role_type", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Weight: kind of role", "The four weights must add up to 1.", 0.25),
  doc("search", "scoring.weights.freshness", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Weight: freshness", "The four weights must add up to 1.", 0.15),
  doc("search", "scoring.weights.angle", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Weight: angle", "The four weights must add up to 1.", 0.1),
  doc("search", "scoring.role_type.student", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Score of a student role", "What a working-student or internship role scores as the kind of role.", 1),
  doc("search", "scoring.role_type.full_time_after_study", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Score of a full-time role after study", "", 0.8),
  doc("search", "scoring.role_type.other", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Score of any other role", "", 0.6),
  doc("search", "scoring.must_haves.also_covered", { type: "terms" }, "Scoring and selection", "Skills your CV covers", "Requirements a posting may name that your CV covers beyond the obvious.", []),
  doc("search", "scoring.must_haves.known_terms", { type: "terms" }, "Scoring and selection", "Skills you do not have", "Requirements that count against a posting when it names them.", []),
  doc("search", "scoring.angles.full_at", { type: "number", min: 0.0001 }, "Scoring and selection", "Angle matches for a full score", "", 6),
  doc("search", "scoring.angles.keywords", { type: "json" }, "Scoring and selection", "Angles", "A map from an angle's name to the words that show it.", {}),
  doc("search", "dedupe.title_similarity", { type: "number", min: 0, max: 1 }, "Scoring and selection", "Title similarity for duplicates", "Two postings of one company with titles at least this alike are one job.", 0.75),

  doc("search", "discovery_budget_minutes", { type: "number", min: 0.001, max: 10080 }, "Discovery limits", "Reading time (minutes)", "How long a discovery read may take; sources not read by then carry over to the next run.", 75),
  rate("concurrency", "Requests at once per host", "", { type: "int", min: 1, max: 1000 }, limits.concurrency),
  rate("requests_per_second", "Requests a second per host", "", { type: "number", min: 0.001, max: 1000 }, limits.requestsPerSecond),
  rate("max_attempts", "Attempts per request", "", { type: "int", min: 1, max: 100 }, limits.maxAttempts),
  rate("base_delay_ms", "First retry delay (ms)", "", { type: "int", min: 0, max: 3600000 }, limits.baseDelayMs),
  rate("max_delay_ms", "Longest retry delay (ms)", "", { type: "int", min: 0, max: 3600000 }, limits.maxDelayMs),
  rate("timeout_ms", "Request timeout (ms)", "", { type: "int", min: 1, max: 3600000 }, limits.timeoutMs),
  rate("parallel_boards", "Boards read at once", "Boards on different hosts are read at once; boards sharing a host are read in turn.", { type: "int", min: 1, max: 1000 }, 4),
  rate("details_max_age_days", "Reuse a detail for (days)", "How long a SmartRecruiters or Workday detail is reused before it is read again.", { type: "number", min: 0, max: 3650 }, 7),

  doc("pipeline", "max_rounds", { type: "int", min: 1, max: 1000 }, "A run", "Search rounds", "Discovery rounds a run may have: once applying drains a round, the next reads the boards again.", DEFAULT_PIPELINE_CONFIG.maxRounds),
  doc("pipeline", "timezone", { type: "text", placeholder: "Europe/Berlin" }, "A run", "Time zone", "The time zone clock times (a daily start, quiet hours) are read in.", DEFAULT_PIPELINE_CONFIG.timezone),

  gate("new_system", "First time through an application system", "The first application through a system Otium has not applied through before.", DEFAULT_PIPELINE_CONFIG.approval.newSystem, { upgrade: (v) => (v === true ? "ask" : v === false ? "apply" : v) }),
  gate("ask_band", "Match in the ask band", "A job whose match is below the apply band.", DEFAULT_PIPELINE_CONFIG.approval.askBand),
  gate("new_text", "Letter with new text", "A cover letter using a sentence proposed for this application.", DEFAULT_PIPELINE_CONFIG.approval.newText),
  gate("watch_list", "Company on the watch list", "A job at one of the companies you watch.", DEFAULT_PIPELINE_CONFIG.approval.watchList),
  doc("pipeline", "approval.watched_companies", { type: "terms" }, "Gate", "Watch list", "Companies you want a say about. Legal forms such as GmbH are ignored.", []),
  gate("company_system", "Route: application system", "A job applied for through an application system Otium has a runbook for.", DEFAULT_PIPELINE_CONFIG.approval.companySystem),
  gate("company_page", "Route: company's own page", "A job applied for on a page no runbook covers. Jobs on job boards are always yours to apply by hand.", DEFAULT_PIPELINE_CONFIG.approval.companyPage),
  doc("pipeline", "approval.always", { type: "bool" }, "Gate", "Ask before every application", "Ask before submitting any application.", DEFAULT_PIPELINE_CONFIG.approval.always),

  doc("pipeline", "tracker.follow_up_days", { type: "int", min: 1, max: 365 }, "A run", "Follow up after (days)", "An application with no reply and no follow-up date asks for one after this many days.", DEFAULT_PIPELINE_CONFIG.followUpDays),

  ...caps,
  doc("pipeline", "pacing.min_gap_seconds", { type: "int", min: 0, max: 3600 }, "Caps and pacing", "Shortest pause (seconds)", "After an action on a site the next waits a random gap between the shortest and the longest.", DEFAULT_PIPELINE_CONFIG.minGapSeconds),
  doc("pipeline", "pacing.max_gap_seconds", { type: "int", min: 0, max: 3600 }, "Caps and pacing", "Longest pause (seconds)", "Not less than the shortest.", DEFAULT_PIPELINE_CONFIG.maxGapSeconds),

  doc("pipeline", "notifications.silent", { type: "bool" }, "Notifications", "Silent", "Nothing notifies you until you turn this off; what happened is told once afterwards.", false),
  doc("pipeline", "notifications.quiet_hours.enabled", { type: "bool" }, "Notifications", "Quiet hours", "Stay silent between two clock times every day.", false),
  doc("pipeline", "notifications.quiet_hours.start", { type: "clock" }, "Notifications", "Quiet hours from", "HH:MM in your time zone; the hours may wrap past midnight.", "23:00"),
  doc("pipeline", "notifications.quiet_hours.end", { type: "clock" }, "Notifications", "Quiet hours until", "HH:MM; must differ from the start.", "08:00"),

  doc("pipeline", "accounts.address", { type: "email" }, "Portal accounts", "Address for portal accounts", "In the mailbox the pipeline reads, for example you+jobs@gmail.com. Empty makes no accounts.", ""),
  doc("pipeline", "accounts.reserve", { type: "email", nullable: true }, "Portal accounts", "Reserve address", "For a portal that blocks the first. Empty has none.", null),

  env("agent.kind", "AUTOPILOT_AGENT", { type: "choice", options: AGENT_KINDS }, "Agent", "Agent", "The agent Start, Resume and Apply now run in.", "hermes", { restart: false }),
  env("agent.model", "AUTOPILOT_AGENT_MODEL", { type: "text" }, "Agent", "Agent model", "For Claude Code or Codex; empty is the agent's own default.", "", {
    restart: false,
    check: (value, get) => (isModelAgent(get("agent.kind")) ? modelProblem(get("agent.kind") as ModelAgent, String(value), "") : null),
  }),
  env("agent.effort", "AUTOPILOT_AGENT_EFFORT", { type: "text" }, "Agent", "Agent effort", "For Claude Code or Codex; empty is the agent's own default.", "", {
    restart: false,
    check: (value, get) => (isModelAgent(get("agent.kind")) ? modelProblem(get("agent.kind") as ModelAgent, "", String(value)) : value === "" ? null : `${String(get("agent.kind"))} takes its effort from its own settings.`),
  }),
  env("agent.command", "AUTOPILOT_AGENT_COMMAND", { type: "text" }, "Agent", "Agent command", "The command the agent starts with, when not on the usual path.", "", { restart: false, cliOnly: true }),

  env("model.api", "AUTOPILOT_MODEL_API", { type: "text", placeholder: "https://openrouter.ai/api/v1" }, "Model", "Endpoint", "An OpenAI-compatible endpoint. The key is in the Keychain.", "", { secretOf: "model-key", check: (v) => httpUrl(v, false) }),
  env("model.models", "AUTOPILOT_MODEL_MODELS", { type: "terms" }, "Model", "Models", "Tried in this order.", []),
  env("model.vision_models", "AUTOPILOT_MODEL_VISION_MODELS", { type: "terms" }, "Model", "Vision models", "Models that read screenshots, tried in this order.", []),

  env("mail.provider", "AUTOPILOT_MAIL", { type: "choice", options: ["", "imap", "mailflare", "none"] }, "Mailbox", "Mailbox", "Empty chooses IMAP when its host is set, else Mailflare.", ""),
  env("mail.imap_host", "AUTOPILOT_IMAP_HOST", { type: "text" }, "Mailbox", "IMAP host", "The password is in the Keychain.", "", { secretOf: "imap-password" }),
  env("mail.imap_user", "AUTOPILOT_IMAP_USER", { type: "text" }, "Mailbox", "IMAP user", "", "", { secretOf: "imap-password" }),
  env("mail.imap_port", "AUTOPILOT_IMAP_PORT", { type: "int", min: 1, max: 65535 }, "Mailbox", "IMAP port", "", 993, { secretOf: "imap-password" }),
  env("mail.mailflare_url", "MAILFLARE_MCP_URL", { type: "text" }, "Mailbox", "Mailflare address", "The key is in the Keychain.", "", { secretOf: "mailflare-key", check: (v) => httpUrl(v, true) }),
];

const BY_KEY = new Map(DEFINITIONS.map((d) => [d.key, d]));

/** The definition of `key`, or undefined for a key that is no setting. */
export function definition(key: string): SettingDef | undefined {
  return BY_KEY.get(key);
}

/** An empty value, or an http(s) address (https only when `https`). */
function httpUrl(value: unknown, https: boolean): string | null {
  if (value === "") return null;
  try {
    const u = new URL(String(value));
    return (https ? u.protocol === "https:" : u.protocol === "http:" || u.protocol === "https:") ? null : `is a ${https ? "https://" : "http:// or https://"} address.`;
  } catch {
    return "is not a valid address.";
  }
}

function isModelAgent(kind: unknown): boolean {
  return typeof kind === "string" && kind in MODEL_OPTIONS;
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The value as it is stored, or the reason it is no value of this setting's kind. */
export function normalise(def: SettingDef, value: unknown): { ok: true; value: unknown } | { ok: false; message: string } {
  const bad = (message: string) => ({ ok: false as const, message });
  const k = def.kind;
  switch (k.type) {
    case "terms": {
      if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) return bad("is a list of text.");
      return { ok: true, value: [...new Set((value as string[]).map((v) => v.trim()).filter(Boolean))] };
    }
    case "int":
    case "number": {
      if (value === null && k.nullable) return { ok: true, value: null };
      if (typeof value !== "number" || !Number.isFinite(value) || (k.type === "int" && !Number.isInteger(value))) return bad(`is ${k.type === "int" ? "a whole number" : "a number"}${k.nullable ? " or empty" : ""}.`);
      if ((k.min !== undefined && value < k.min) || (k.max !== undefined && value > k.max)) return bad(`is ${k.type === "int" ? "a whole number" : "a number"} from ${k.min ?? "any"} to ${k.max ?? "any"}${k.nullable ? ", or empty" : ""}.`);
      return { ok: true, value };
    }
    case "bool":
      return typeof value === "boolean" ? { ok: true, value } : bad("is on or off.");
    case "text":
      if (typeof value !== "string") return bad("is text.");
      return /[\x00-\x1f\x7f]/.test(value.trim()) ? bad("cannot contain line breaks or control characters.") : { ok: true, value: value.trim() };
    case "email": {
      if (value === null && k.nullable) return { ok: true, value: null };
      if (typeof value !== "string" || !(value.trim() === "" || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim()))) return bad("is an email address, or empty.");
      return { ok: true, value: value.trim() === "" && k.nullable ? null : value.trim() };
    }
    case "choice":
      return typeof value === "string" && k.options.includes(value) ? { ok: true, value } : bad(`is one of ${k.options.map((o) => o || "(empty)").join(", ")}.`);
    case "clock":
      return typeof value === "string" && CLOCK.test(value) ? { ok: true, value } : bad('is a time as "HH:MM".');
    case "json":
      return value !== undefined ? { ok: true, value } : bad("needs a value.");
  }
}
