// The scheduled collection's command line (npm run collect -- <command>).
//
//   collect --out FILE [--previous FILE]
//       Reads the public sources and writes the collected set. --previous is the last
//       set; when it is missing or unreadable the collection starts fresh.
//   check FILE [--guard FILE]
//       Fails (exit 1) when the set holds anything but normalised public posting data:
//       a field outside its schema, a secret, or a personal term the guard lists
//       (default guard: collection-guard.json).
//   fresh FILE
//       Exits 0 when FILE is a readable set at most 12 hours old, as run_discovery
//       would use it, and 1 when it is missing, unreadable or stale. The launcher
//       (scripts/autopilot.sh) runs a collection on the Mac when it is not fresh.
//   guard --profile FILE [--out FILE]
//       Writes the guard: keyed hashes of the personal terms in Harsh's profile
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
import { collect } from "./collect.ts";
import { checkSet, GUARD_KEY_MIN_LENGTH, guardFromProfile, readGuard, writeGuard } from "./guard.ts";
import { loadCollection, readCollectedSet, writeCollectedSet, type CollectedSet } from "./set.ts";

const env = process.env;
const [command, ...rest] = process.argv.slice(2);

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function guardKey(): string {
  const key = env["AUTOPILOT_GUARD_KEY"] ?? "";
  if (key.length < GUARD_KEY_MIN_LENGTH) fail(`AUTOPILOT_GUARD_KEY must be set to the guard key (at least ${GUARD_KEY_MIN_LENGTH} characters).`);
  return key;
}

switch (command) {
  case "collect": {
    const { values } = parseArgs({ args: rest, options: { out: { type: "string" }, previous: { type: "string" } } });
    if (values.out === undefined) fail("collect needs --out FILE");
    let previous: CollectedSet | null = null;
    if (values.previous !== undefined && existsSync(values.previous)) {
      try {
        previous = readCollectedSet(values.previous);
      } catch (error) {
        console.warn(`Starting fresh: ${error instanceof Error ? error.message : String(error)}`);
      }
    } else if (values.previous !== undefined) {
      console.warn(`Starting fresh: no previous set at ${values.previous}`);
    }
    const set = await collect(
      {
        searchPath: env["AUTOPILOT_SEARCH"] ?? "search.yml",
        companiesPath: env["AUTOPILOT_COMPANIES"] ?? "companies.yml",
        apis: apisFromEnv(env),
        now: clockFromEnv(env),
      },
      previous,
    );
    writeCollectedSet(values.out, set);
    const postings = set.boards.reduce((n, b) => n + b.postings.length, 0);
    const failed = set.boards.filter((b) => b.error !== null);
    console.log(`Collected ${postings} postings from ${set.boards.length} boards and searches into ${values.out}.`);
    console.log(`${set.discovered.length} discovered boards carried to the next collection.`);
    for (const b of failed) console.log(`  ${b.system} ${b.board}: ${b.error}`);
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
    fail("usage: npm run collect -- collect --out FILE [--previous FILE] | check FILE [--guard FILE] | fresh FILE | guard --profile FILE [--out FILE]");
}
