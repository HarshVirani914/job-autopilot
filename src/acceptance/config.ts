// Builds the acceptance run's three configs from FIXED inputs, never the user's, so the
// verdict does not change when the user tunes their own: fixtures/search.yml (a frozen
// copy) and examples/user-data/pipeline.yml. The result reads only the mock site, with
// every mock posting selected, the scenario's LinkedIn cap and short pacing.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parse, stringify } from "yaml";

import { DISCOVERY_SOURCES } from "../mock-site/discovery.ts";
import { ACCEPTANCE_LINKEDIN_CAP, SCENARIO_RUN_KEYS } from "./scenario.ts";

/** The mailbox ATS accounts are created with in the acceptance run; the fake Mailflare reads it. */
export const ACCEPTANCE_MAILBOX = "autopilot@mailflare.mock";

/** Title topics the mock postings need on top of the real ones. */
const EXTRA_TITLES = ["Computer Vision", "Robotics"];
/** Exclusions that would drop a mock posting the acceptance run must apply to. */
const DROPPED_EXCLUSIONS = ["Computer Vision"];
/** Days: the board postings carry fixed dates, so the window must reach far back. */
const FRESHNESS_DAYS = 3650;

/**
 * Every mock posting is selected: the criteria need Greenhouse 1003, Personio 3001 and
 * Workday 2001 and 2002 in the run, and the real batch_size of 15 cut some of them by
 * rank. early_select_score keeps its meaning; only the cap is lifted.
 */
export const ACCEPTANCE_BATCH_SIZE = SCENARIO_RUN_KEYS.length;

type Doc = Record<string, unknown>;

function record(value: unknown): Doc {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Doc) : {};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

export function acceptanceSearch(realYaml: string): Doc {
  const doc = record(parse(realYaml));
  const titles = record(doc["titles"]);
  const en = strings(titles["en"]);
  doc["titles"] = { ...titles, en: [...en, ...EXTRA_TITLES.filter((t) => !en.includes(t))], de: strings(titles["de"]) };
  doc["exclusions"] = strings(doc["exclusions"]).filter((e) => !DROPPED_EXCLUSIONS.includes(e));
  doc["freshness_days"] = Math.max(Number(doc["freshness_days"]) || 0, FRESHNESS_DAYS);
  doc["sources"] = DISCOVERY_SOURCES.map((s) => ({ ...s }));
  delete doc["bundesagentur"];
  doc["batch_size"] = Math.max(Number(doc["batch_size"]) || 0, ACCEPTANCE_BATCH_SIZE);
  const boards = record(doc["job_boards"]);
  const keywords = strings(boards["keywords"]);
  doc["job_boards"] = {
    ...boards,
    sites: ["linkedin", "xing", "stepstone", "indeed"],
    keywords: keywords.slice(0, 1).length > 0 ? keywords.slice(0, 1) : ["Werkstudent KI"],
    location: typeof boards["location"] === "string" ? boards["location"] : "Deutschland",
  };
  // The mock night judges the agent, not the match: every tailored job goes on.
  doc["match"] = { apply_from: 0, ask_from: 0, gap_tolerance: 100 };
  return doc;
}

export function acceptancePipeline(realYaml: string): Doc {
  const doc = record(parse(realYaml));
  const caps = record(doc["caps"]);
  doc["caps"] = { ...caps, linkedin: { ...record(caps["linkedin"]), applications: ACCEPTANCE_LINKEDIN_CAP } };
  doc["pacing"] = { min_gap_seconds: 5, max_gap_seconds: 15 };
  doc["accounts"] = { address: ACCEPTANCE_MAILBOX, reserve: null };
  // Nobody is there to say yes at night, and the morning approves nothing the scenario does not name.
  doc["approval"] = { new_system: "apply", ask_band: "apply", new_text: "apply", watch_list: "apply", company_system: "apply", company_page: "apply", always: false };
  return doc;
}

export interface AcceptancePaths {
  search: string;
  pipeline: string;
  companies: string;
}

/** Writes the three configs into `dir` from the real search.yml and pipeline.yml; returns their paths. */
export function writeAcceptanceConfigs(dir: string, real: { search: string; pipeline: string }): AcceptancePaths {
  mkdirSync(dir, { recursive: true });
  const paths = { search: join(dir, "search.yml"), pipeline: join(dir, "pipeline.yml"), companies: join(dir, "companies.yml") };
  const header = "# Written by src/acceptance/config.ts for the acceptance run (docs/acceptance.md); not the user's config.\n";
  writeFileSync(paths.search, header + stringify(acceptanceSearch(readFileSync(real.search, "utf8"))));
  // pipeline.yml may be missing: the defaults then take the acceptance changes.
  let pipeline = "";
  try {
    pipeline = readFileSync(real.pipeline, "utf8");
  } catch {
    pipeline = "";
  }
  writeFileSync(paths.pipeline, header + stringify(acceptancePipeline(pipeline)));
  writeFileSync(paths.companies, `${header}companies: []\n`);
  return paths;
}
