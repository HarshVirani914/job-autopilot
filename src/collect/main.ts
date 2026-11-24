// The scheduled collection's command line (npm run collect -- <command>).
//
//   collect --out FILE [--previous FILE] [--skip SYSTEM,...]
//       Reads the public sources and writes the collected set. --previous is the last
//       set; when it is missing or unreadable the collection starts fresh. Sources of a
//       skipped system are listed as not read (the Collect workflow skips workday).
//   complete FILE [--previous FILE]
//       Reads now every source the set at FILE did not read completely (skipped,
//       failed or partly read) and writes the set back with them. --previous is the set
//       completed last time, for first-seen times and reusable details. The launcher
//       runs it on the Mac when the downloaded set is fresh.
//   check FILE [--guard FILE]
//       Fails (exit 1) when the set holds anything but normalised public posting data:
//       a field outside its schema, a secret, or a personal term the guard lists
//       (default guard: collection-guard.json).
//   fresh FILE
//       Exits 0 when FILE is a readable set at most 12 hours old, as run_discovery
//       would use it, and 1 when it is missing, unreadable or stale. The launcher
//       (scripts/autopilot.sh) runs a collection on the Mac when it is not fresh.
//   guard --profile FILE [--out FILE]
//       Writes the guard: keyed hashes of the personal terms in the user's profile
//       (default out: collection-guard.json). Run it locally after changing them.
//
// check and guard hash with AUTOPILOT_GUARD_KEY (at least 32 characters; the Actions
// secret COLLECTION_GUARD_KEY), and both fail without it.
//
// AUTOPILOT_SEARCH, AUTOPILOT_COMPANIES, the AUTOPILOT_*_API variables and AUTOPILOT_NOW
// work as for the pipeline server (src/pipeline/main.ts).

import { existsSync, readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";

import { apisFromEnv, clockFromEnv } from "../discovery/adapters.ts";
import { SOURCES, type Source } from "../discovery/posting.ts";
import { collect, complete } from "./collect.ts";
import { checkSet, GUARD_KEY_MIN_LENGTH, guardFromProfile, readGuard, writeGuard } from "./guard.ts";
import { loadCollection, readCollectedSet, writeCollectedSet, type CollectedSet } from "./set.ts";

const env = process.env;
const [command, ...rest] = process.argv.slice(2);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function readPrevious(path: string | undefined): CollectedSet | null {
  if (path === undefined) return null;
  if (!existsSync(path)) {
    console.warn(`Starting fresh: no previous set at ${path}`);
    return null;
  }
  try {
    return readCollectedSet(path);
  } catch (error) {
    console.warn(`Starting fresh: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function parseSkip(value: string | undefined): Source[] {
  const systems = (value ?? "").split(",").map((s) => s.trim()).filter((s) => s !== "");
  for (const s of systems) if (!(SOURCES as readonly string[]).includes(s)) fail(`--skip: unknown system ${s} (one of ${SOURCES.join(", ")})`);
  return systems as Source[];
}

function config(skip: Source[] = []) {
  return {
    searchPath: env["AUTOPILOT_SEARCH"] ?? "search.yml",
    companiesPath: env["AUTOPILOT_COMPANIES"] ?? "companies.yml",
    apis: apisFromEnv(env),
    now: clockFromEnv(env),
    skip,
  };
}

function report(set: CollectedSet, verb: string, file: string): void {
  const postings = set.boards.reduce((n, b) => n + b.postings.length, 0);
  const failed = set.boards.filter((b) => b.error !== null);
  console.log(`${verb} ${postings} postings from ${set.boards.length} boards and searches into ${file}.`);
  console.log(`${set.discovered.length} discovered boards carried to the next collection.`);
  const skipped = failed.filter((b) => b.error?.startsWith("skipped:"));
  if (skipped.length > 0) console.log(`  ${skipped.length} sources skipped (${[...new Set(skipped.map((b) => b.system))].join(", ")}).`);
  for (const b of failed) if (!b.error?.startsWith("skipped:")) console.log(`  ${b.system} ${b.board}: ${b.error}`);
}

function guardKey(): string {
  const key = env["AUTOPILOT_GUARD_KEY"] ?? "";
  if (key.length < GUARD_KEY_MIN_LENGTH) fail(`AUTOPILOT_GUARD_KEY must be set to the guard key (at least ${GUARD_KEY_MIN_LENGTH} characters).`);
  return key;
}

switch (command) {
  case "collect": {
    const { values } = parseArgs({
      args: rest,
      options: { out: { type: "string" }, previous: { type: "string" }, skip: { type: "string" } },
    });
    if (values.out === undefined) fail("collect needs --out FILE");
    const set = await collect(config(parseSkip(values.skip)), readPrevious(values.previous));
    writeCollectedSet(values.out, set);
    report(set, "Collected", values.out);
    break;
  }
  case "complete": {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { previous: { type: "string" } } });
    const file = positionals[0] ?? fail("complete needs the set FILE");
    let set: CollectedSet;
    try {
      set = readCollectedSet(file);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    const incomplete = set.boards.filter((b) => b.error !== null).length;
    console.log(`Reading the ${incomplete} sources ${file} did not read completely…`);
    const completed = await complete(config(), set, readPrevious(values.previous));
    writeCollectedSet(file, completed);
    report(completed, "Completed", file);
    break;
  }
  case "check": {
    const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: { guard: { type: "string" } } });
    const file = positionals[0] ?? fail("check needs the set FILE");
    const guardPath = values.guard ?? "collection-guard.json";
    if (!existsSync(guardPath)) fail(`No guard at ${guardPath}; build it with: npm run collect -- guard --profile <profile>`);
    let doc: unknown;
    try {
      doc = JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
    } catch (error) {
      fail(`${file} is not a gzip-compressed JSON file: ${error instanceof Error ? error.message : String(error)}`);
    }
    const problems = checkSet(doc, readGuard(guardPath), guardKey());
    if (problems.length > 0) {
      for (const p of problems.slice(0, 50)) console.error(p);
      fail(`${file} failed the leak check with ${problems.length} problems; it must not be uploaded.`);
    }
    console.log(`${file} holds only normalised public posting data.`);
    break;
  }
  case "fresh": {
    const file = rest[0] ?? fail("fresh needs the set FILE");
    const collection = loadCollection(file, clockFromEnv(env)());
    console.log(collection.status === "fresh" ? `${file} is fresh (collected ${collection.collectedAt}).` : `${file} is ${collection.status}: ${collection.detail}`);
    process.exit(collection.status === "fresh" ? 0 : 1);
  }
  case "guard": {
    const { values } = parseArgs({ args: rest, options: { profile: { type: "string" }, out: { type: "string" } } });
    if (values.profile === undefined) fail("guard needs --profile FILE");
    const out = values.out ?? "collection-guard.json";
    const guard = guardFromProfile(values.profile, guardKey());
    writeGuard(out, guard);
    console.log(`Wrote ${guard.hmacSha256.length} hashed personal terms to ${out}.`);
    break;
  }
  default:
    fail("usage: npm run collect -- collect --out FILE [--previous FILE] [--skip SYSTEM,...] | complete FILE [--previous FILE] | check FILE [--guard FILE] | fresh FILE | guard --profile FILE [--out FILE]");
}
