// The company registry: companies with their
// application system and board, from four kinds of source:
//
// - the seed lists vendored under registry/seeds/ (work-in-germany's config.yml and
//   ats-scrapers' ats-companies CSVs; registry/seeds/README.md records their
//   provenance and licences);
// - companies.yml, the companies the user adds by hand (source `manual`);
// - boards discovered from the apply URLs of the postings discovery reads.
//
// This module reads the lists and recognises boards in URLs; the store keeps the
// entries with their sources and live, dead or pruned status.

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { parse } from "yaml";
import { z } from "zod";

import type { Source } from "./posting.ts";
import { readDocument, type ConfigSource } from "../settings/source.ts";
import { errorMessage } from "../util/error.ts";

export const REGISTRY_SOURCES = ["work-in-germany", "ats-scrapers", "manual", "discovered"] as const;
export type RegistrySource = (typeof REGISTRY_SOURCES)[number];

/**
 * unchecked: never read. live: the last read answered. dead: the last read found no
 * board (404). pruned: no board on `prune_after` separate days in a row; a pruned
 * entry is kept but no longer read.
 */
export const BOARD_STATUSES = ["unchecked", "live", "dead", "pruned"] as const;
export type BoardStatus = (typeof BOARD_STATUSES)[number];

/** Systems with company boards; the Bundesagentur is a search, not a board. */
export const BOARD_SYSTEMS = [
  "greenhouse",
  "lever",
  "ashby",
  "smartrecruiters",
  "workday",
  "personio",
  "recruitee",
  "join",
  "workable",
  "softgarden",
  "dvinci",
] as const satisfies readonly Source[];
export type BoardSystem = (typeof BOARD_SYSTEMS)[number];

/** A board as a list names it, in the form its adapter reads. */
export interface BoardRef {
  system: BoardSystem;
  board: string;
  company: string | null;
}

export interface SeedList {
  source: RegistrySource;
  entries: BoardRef[];
  /** Entries that name no board an adapter can read, with the reason. */
  rejected: { entry: string; reason: string }[];
}

export class RegistryError extends Error {}

/** Whether `system` is a source system that has company boards. */
export function isBoardSystem(system: string): system is BoardSystem {
  return (BOARD_SYSTEMS as readonly string[]).includes(system);
}

const SLUG = /^[^\s/?#]+$/;
const ACCOUNT = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
const WORKDAY = /^https:\/\/([a-z0-9-]+\.wd\d+\.myworkdayjobs\.com)\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)/i;
const LEVER_EU = /^https:\/\/jobs\.eu\.lever\.co\/([^/?#]+)/i;
const LEVER_US = /^https:\/\/jobs\.lever\.co\/([^/?#]+)/i;

/**
 * The board in the one form the registry keeps for it, or null when it is no board
 * the system's adapter can read: Lever a slug (US) or https://jobs.eu.lever.co/{slug},
 * Workday https://{tenant}.wdN.myworkdayjobs.com/{site}, the systems that give each
 * account a host of its own the account name in lower case, the others a slug.
 */
export function canonicalBoard(system: BoardSystem, board: string): string | null {
  const raw = board.trim();
  switch (system) {
    case "lever": {
      const eu = LEVER_EU.exec(raw);
      if (eu) return `https://jobs.eu.lever.co/${eu[1]}`;
      const us = LEVER_US.exec(raw);
      if (us) return us[1] as string;
      return SLUG.test(raw) && !raw.includes(":") ? raw : null;
    }
    case "workday": {
      const m = WORKDAY.exec(raw);
      return m ? `https://${(m[1] as string).toLowerCase()}/${m[2]}` : null;
    }
    case "personio":
    case "recruitee":
    case "softgarden":
    case "dvinci": {
      const account = raw.toLowerCase();
      return ACCOUNT.test(account) ? account : null;
    }
    case "ashby":
      // Ashby board names may hold spaces ("Hamming AI").
      return /^[^/?#:]+$/.test(raw) ? raw : null;
    default:
      return SLUG.test(raw) && !raw.includes(":") ? raw : null;
  }
}

/** The registry's key for a board: system and board, case ignored. */
export function boardKey(system: BoardSystem, board: string): string {
  return `${system}:${(canonicalBoard(system, board) ?? board.trim()).toLowerCase()}`;
}

/**
 * The board an apply URL points to, when it is the page of a posting on a system
 * discovery can read: Bundesagentur postings name the employer's own page, and a
 * job-board posting links to the company's application system.
 */
export function boardFromUrl(url: string): { system: BoardSystem; board: string } | null {
  if (!URL.canParse(url.trim())) return null;
  const u = new URL(url.trim());
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.split("/").filter((s) => s !== "").map(safeDecode);
  const [first = "", second = "", third = ""] = path;
  const ref = (system: BoardSystem, board: string): { system: BoardSystem; board: string } | null => {
    const canonical = board === "" ? null : canonicalBoard(system, board);
    return canonical === null ? null : { system, board: canonical };
  };
  const account = (suffix: string): string | null => {
    if (!host.endsWith(suffix)) return null;
    const label = host.slice(0, -suffix.length);
    return label === "www" || !ACCOUNT.test(label) ? null : label;
  };

  if (host === "boards.greenhouse.io" || host === "job-boards.greenhouse.io") {
    if (first === "embed") return ref("greenhouse", u.searchParams.get("for") ?? "");
    return ref("greenhouse", first);
  }
  if (host === "jobs.lever.co") return ref("lever", first);
  if (host === "jobs.eu.lever.co") return first === "" ? null : ref("lever", `https://jobs.eu.lever.co/${first}`);
  if (host === "jobs.ashbyhq.com") return ref("ashby", first);
  if (host === "jobs.smartrecruiters.com" || host === "careers.smartrecruiters.com") {
    if (first.toLowerCase() === "oneclick-ui") return second === "company" ? ref("smartrecruiters", third) : null;
    return ref("smartrecruiters", first);
  }
  if (/^[a-z0-9-]+\.wd\d+\.myworkdayjobs\.com$/.test(host)) return ref("workday", url.trim());
  if (host === "join.com" || host === "www.join.com") return first === "companies" ? ref("join", second) : null;
  if (host === "apply.workable.com") return first === "j" || first === "api" ? null : ref("workable", first);
  for (const [system, suffix] of [
    ["personio", ".jobs.personio.de"],
    ["personio", ".jobs.personio.com"],
    ["recruitee", ".recruitee.com"],
    ["softgarden", ".career.softgarden.de"],
    ["dvinci", ".dvinci-hr.com"],
  ] as const) {
    const name = account(suffix);
    if (name !== null) return ref(system, name);
  }
  return null;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The ats-scrapers CSV for each board system (d.vinci has none). */
const ATS_SCRAPERS_FILES: Partial<Record<BoardSystem, string>> = {
  greenhouse: "greenhouse.csv",
  lever: "lever.csv",
  ashby: "ashby.csv",
  smartrecruiters: "smartrecruiters.csv",
  workday: "workday.csv",
  personio: "personio.csv",
  recruitee: "recruitee.csv",
  join: "join_com.csv",
  workable: "workable.csv",
  softgarden: "softgarden.csv",
};

/** Reads the vendored seed lists in `dir`: ats-scrapers/*.csv and work-in-germany/config.yml. */
export function loadSeeds(dir: string): SeedList[] {
  if (!existsSync(dir)) throw new RegistryError(`The registry seed folder ${dir} does not exist.`);
  return [readWorkInGermany(join(dir, "work-in-germany", "config.yml")), readAtsScrapers(join(dir, "ats-scrapers"))];
}

function readAtsScrapers(dir: string): SeedList {
  const list: SeedList = { source: "ats-scrapers", entries: [], rejected: [] };
  for (const [system, file] of Object.entries(ATS_SCRAPERS_FILES) as [BoardSystem, string][]) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    const [header = [], ...rows] = parseCsv(readFileSync(path, "utf8"));
    const col = (name: string): number => header.findIndex((h) => h.trim().toLowerCase() === name);
    const [name, slug, url] = [col("name"), col("slug"), col("url")];
    for (const row of rows) {
      if (row.every((cell) => cell.trim() === "")) continue;
      const cell = (i: number): string => (i < 0 ? "" : (row[i] ?? "").trim());
      // Lever's EU boards and Workday sites are named by their URL; a legacy two-column
      // file has the slug in its url column.
      const fromUrl = system === "workday" || (system === "lever" && LEVER_EU.test(cell(url)));
      const raw = fromUrl ? cell(url) : cell(slug) || cell(url);
      const board = canonicalBoard(system, raw);
      if (board === null) {
        list.rejected.push({ entry: `${file}: ${row.join(",")}`, reason: `no ${system} board in "${raw}"` });
      } else {
        list.entries.push({ system, board, company: cell(name) || null });
      }
    }
  }
  return list;
}

function readWorkInGermany(path: string): SeedList {
  const list: SeedList = { source: "work-in-germany", entries: [], rejected: [] };
  if (!existsSync(path)) return list;
  const doc = parse(readFileSync(path, "utf8")) as Record<string, unknown> | null;
  // Each section names the board under its own key.
  const sections: [BoardSystem, (e: Record<string, unknown>) => string][] = [
    ["greenhouse", (e) => str(e["board"])],
    ["lever", (e) => str(e["company"])],
    ["personio", (e) => str(e["slug"])],
    ["smartrecruiters", (e) => str(e["company_id"])],
    ["workday", (e) => `${str(e["base_url"]).replace(/\/+$/, "")}/${str(e["site"])}`],
  ];
  for (const [system, boardOf] of sections) {
    const entries = doc?.[system];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries as unknown[]) {
      const e = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
      const raw = boardOf(e);
      const board = canonicalBoard(system, raw);
      if (board === null) {
        list.rejected.push({ entry: `${system}: ${str(e["name"]) || raw}`, reason: `no ${system} board in "${raw}"` });
      } else {
        list.entries.push({ system, board, company: str(e["name"]) || null });
      }
    }
  }
  return list;
}

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" ? String(value) : "";
}

/** RFC 4180 CSV: quoted fields may hold commas, quotes ("") and line breaks. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const manualSchema = z.object({
  companies: z
    .array(
      z.object({
        system: z.enum(BOARD_SYSTEMS),
        board: z.string().min(1),
        company: z.string().min(1).optional(),
        note: z.string().optional(),
      }),
    )
    .nullable()
    .default([]),
});

/**
 * Reads the companies the user adds by hand: the company settings, or a companies.yml at a path (a
 * missing file is an empty list). An entry naming no board its adapter can read stops the tool with an error.
 */
export function loadManual(source: ConfigSource): SeedList {
  if (typeof source === "string" && !existsSync(source)) return { source: "manual", entries: [], rejected: [] };
  let read: { doc: unknown; where: string };
  try {
    read = readDocument(source, "companies", "company list");
  } catch (error) {
    throw new RegistryError(`Cannot read the company list ${String(source)}: ${errorMessage(error)}`);
  }
  return parseManual(read.doc, read.where);
}

/** Validates a company list document as loadManual does; throws RegistryError naming `where`. */
export function parseManual(doc: unknown, where: string): SeedList {
  const list: SeedList = { source: "manual", entries: [], rejected: [] };
  const parsed = manualSchema.safeParse(doc ?? {});
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new RegistryError(`The ${where} is invalid: ${issues}`);
  }
  for (const [i, entry] of (parsed.data.companies ?? []).entries()) {
    const board = canonicalBoard(entry.system, entry.board);
    if (board === null) {
      throw new RegistryError(`The ${where} is invalid: companies.${i}.board: "${entry.board}" is no ${entry.system} board`);
    }
    list.entries.push({ system: entry.system, board, company: entry.company ?? null });
  }
  return list;
}

/** Whether a board error says the board does not exist (as opposed to a failed read). */
export function isBoardNotFound(error: string | null): boolean {
  return error !== null && /^board not found\b/.test(error);
}
