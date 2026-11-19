// The acceptance run's configs (issue #73), derived from the real ones so the run uses
// Harsh's scoring, caps and answers but reads only the mock site:
//   search.yml    sources: the mock site's Greenhouse, Workday and Personio boards only; no
//                 Bundesagentur searches; every mock title passes the title filters (the
//                 mock postings include "Intern Computer Vision" and "Robotics Software");
//                 a freshness window wide enough for the board postings' fixed dates; one
//                 job-board search per board (the mock boards list every posting whatever
//                 the search).
//   pipeline.yml  run window off (the acceptance runs at any hour), the same caps, shorter
//                 pacing, and the ATS account address on the fake Mailflare's mailbox.
//   companies.yml no hand-added companies.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { parse, stringify } from "yaml";

import { DISCOVERY_SOURCES } from "../mock-site/discovery.ts";

/** The mailbox ATS accounts are created with in the acceptance run; the fake Mailflare reads it. */
export const ACCEPTANCE_MAILBOX = "autopilot@mailflare.mock";

/** Title topics the mock postings need on top of the real ones. */
const EXTRA_TITLES = ["Computer Vision", "Robotics"];
/** Exclusions that would drop a mock posting the acceptance run must apply to. */
const DROPPED_EXCLUSIONS = ["Computer Vision"];
/** Days: the board postings carry fixed dates (November 2026). */
const FRESHNESS_DAYS = 3650;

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
  const boards = record(doc["job_boards"]);
  const keywords = strings(boards["keywords"]);
  doc["job_boards"] = {
    ...boards,
    sites: ["linkedin", "xing", "stepstone", "indeed"],
    keywords: keywords.slice(0, 1).length > 0 ? keywords.slice(0, 1) : ["Werkstudent KI"],
    location: typeof boards["location"] === "string" ? boards["location"] : "Deutschland",
  };
  return doc;
}

export function acceptancePipeline(realYaml: string): Doc {
  const doc = record(parse(realYaml));
  doc["run_window"] = { ...record(doc["run_window"]), enabled: false };
  doc["pacing"] = { min_gap_seconds: 5, max_gap_seconds: 15 };
  doc["accounts"] = { address: ACCEPTANCE_MAILBOX, reserve: null };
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
  const header = "# Written by src/acceptance/config.ts for the acceptance run (docs/acceptance.md); not Harsh's config.\n";
  writeFileSync(paths.search, header + stringify(acceptanceSearch(readFileSync(real.search, "utf8"))));
  // pipeline.yml may be missing: the spec's values, with the acceptance changes.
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
