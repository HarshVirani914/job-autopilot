// Issue #12: the scheduled collection. The collector and the leak check are driven
// through their command line (npm run collect), the way the workflow runs them, and
// read through the set file they write; the nightly merge is driven through
// run_discovery of the pipeline server.

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, afterEach, before, describe, test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";

import { COMPANIES, DiscoveryKit, NOW, SEARCH, expectedId, type BoardView } from "./discovery-kit.ts";

const kit = new DiscoveryKit();
before(() => kit.before());
after(() => kit.after());
afterEach(() => kit.afterEach());

const CLI = new URL("../src/collect/main.ts", import.meta.url).pathname;
const GUARD_KEY = "test-guard-key-0123456789abcdef0123456789";
const run = promisify(execFile);

interface CollectedPosting {
  id: string;
  title: string;
  description: string;
  firstSeen: string;
  lastSeen: string;
  [field: string]: unknown;
}

interface CollectedSet {
  version: number;
  collectedAt: string;
  boards: { system: string; board: string; company: string | null; error: string | null; postings: CollectedPosting[] }[];
  discovered: { system: string; board: string; company: string | null }[];
}

interface Collection {
  status: string;
  collectedAt: string | null;
  detail: string | null;
}

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-collect-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** The test search config plus a Bundesagentur search whose postings name other boards. */
function searchWithLinks(dir: string): string {
  const path = join(dir, "search.yml");
  writeFileSync(path, `${readFileSync(SEARCH, "utf8")}\nbundesagentur:\n  keywords: [Links]\n  germany_wide: true\n`);
  return path;
}

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await run(process.execPath, [CLI, ...args], {
      env: { PATH: process.env["PATH"] ?? "", AUTOPILOT_SEARCH: SEARCH, AUTOPILOT_COMPANIES: COMPANIES, ...kit.apiEnv, ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code: number; stdout: string; stderr: string };
    return { code: e.code, stdout: e.stdout, stderr: e.stderr };
  }
}

async function collect(out: string, now: string, env: Record<string, string> = {}, previous?: string): Promise<CollectedSet> {
  const res = await cli(["collect", "--out", out, ...(previous ? ["--previous", previous] : [])], { AUTOPILOT_NOW: now, ...env });
  assert.equal(res.code, 0, res.stderr);
  return readSet(out);
}

function readSet(path: string): CollectedSet {
  return JSON.parse(gunzipSync(readFileSync(path)).toString("utf8")) as CollectedSet;
}

function writeSet(path: string, set: unknown): void {
  writeFileSync(path, gzipSync(JSON.stringify(set)));
}

function board(set: CollectedSet, system: string, name: string): CollectedSet["boards"][number] {
  const found = set.boards.find((b) => b.system === system && b.board === name);
  assert.ok(found, `${system} ${name} is not in the set`);
  return found;
}

describe("collection", () => {
  test("reads search.yml's boards and searches into a compressed set of normalised postings", async (t) => {
    const dir = tempDir(t);
    const set = await collect(join(dir, "set.json.gz"), "2026-11-15T14:00:00.000Z", { AUTOPILOT_SEARCH: searchWithLinks(dir) });

    assert.equal(set.version, 1);
    assert.equal(set.collectedAt, "2026-11-15T14:00:00.000Z");
    assert.deepEqual(
      set.boards.map((b) => [b.system, b.board, b.error]),
      [
        ["greenhouse", "acme", null],
        ["bundesagentur", "Links", null],
      ],
    );
    const acme = board(set, "greenhouse", "acme");
    assert.equal(acme.postings.length, 9);
    const werkstudent = acme.postings.find((p) => p.id === expectedId("7001001"));
    assert.equal(werkstudent?.title, "Werkstudent Machine Learning (m/w/d)");
    assert.deepEqual(
      Object.keys(werkstudent ?? {}).sort(),
      ["applyUrl", "board", "company", "contentHash", "description", "firstSeen", "id", "lastSeen", "location", "postedAt", "source", "sourceId", "title"],
    );
    for (const p of acme.postings) assert.deepEqual([p.firstSeen, p.lastSeen], [set.collectedAt, set.collectedAt]);

    // Boards the Bundesagentur postings' apply URLs name, except the one search.yml already reads.
    assert.deepEqual(
      set.discovered.map((d) => `${d.system} ${d.board}`),
      [
        "greenhouse embedco",
        "lever https://jobs.eu.lever.co/euco",
        "ashby Hamming AI",
        "smartrecruiters AcmeGmbH",
        "workday https://acme.wd3.myworkdayjobs.com/External",
        "personio acme",
        "recruitee mittelstand",
        "join acme",
        "workable acme",
        "softgarden acme",
        "dvinci acme",
      ],
    );
  });

  test("the next collection keeps first seen, reads the discovered boards and drops those not found", async (t) => {
    const dir = tempDir(t);
    const env = { AUTOPILOT_SEARCH: searchWithLinks(dir) };
    const first = join(dir, "first.json.gz");
    await collect(first, "2026-11-15T08:00:00.000Z", env);
    const second = await collect(join(dir, "second.json.gz"), "2026-11-15T14:00:00.000Z", env, first);

    for (const p of board(second, "greenhouse", "acme").postings) {
      assert.deepEqual([p.firstSeen, p.lastSeen], ["2026-11-15T08:00:00.000Z", "2026-11-15T14:00:00.000Z"]);
    }
    assert.equal(board(second, "greenhouse", "embedco").error, "board not found (HTTP 404)");
    assert.equal(board(second, "recruitee", "mittelstand").error, "board not found (HTTP 404)");
    assert.equal(board(second, "personio", "acme").error, null);
    assert.ok(board(second, "personio", "acme").postings.length > 0);
    const discovered = second.discovered.map((d) => `${d.system} ${d.board}`);
    assert.ok(!discovered.includes("greenhouse embedco"));
    assert.ok(!discovered.includes("recruitee mittelstand"));
    assert.ok(discovered.includes("personio acme"));
  });

  test("a skipped system is listed as not read, and complete reads what the set lacks", async (t) => {
    const dir = tempDir(t);
    const env = { AUTOPILOT_SEARCH: searchWithLinks(dir) };
    const WORKDAY = "https://acme.wd3.myworkdayjobs.com/External";
    const first = join(dir, "first.json.gz");
    const second = join(dir, "second.json.gz");
    const ci = join(dir, "ci.json.gz");
    // The first collection discovers the Workday board, the second reads it.
    await collect(first, "2026-11-15T02:00:00.000Z", env);
    const read = board(await collect(second, "2026-11-15T08:00:00.000Z", env, first), "workday", WORKDAY);
    assert.equal(read.error, null);
    assert.ok(read.postings.length > 0);

    // The Collect workflow skips Workday: no request reaches it, and the board stays discovered.
    const requests = (): Record<string, number> =>
      Object.fromEntries(Object.entries(kit.servers).map(([system, server]) => [system, server.requests.length]));
    const reset = (): void => {
      for (const server of Object.values(kit.servers)) server.reset();
    };
    reset();
    const res = await cli(["collect", "--out", ci, "--previous", second, "--skip", "workday"], { AUTOPILOT_NOW: "2026-11-15T14:00:00.000Z", ...env });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stdout, /1 sources skipped \(workday\)/);
    assert.equal(requests()["workday"], 0);
    assert.ok((requests()["greenhouse"] ?? 0) > 0);
    const skipped = readSet(ci);
    assert.match(board(skipped, "workday", WORKDAY).error ?? "", /^skipped: workday/);
    assert.deepEqual(board(skipped, "workday", WORKDAY).postings, []);
    assert.equal(board(skipped, "greenhouse", "acme").error, null);
    assert.ok(skipped.discovered.some((d) => d.system === "workday" && d.board === WORKDAY));

    // On the Mac, complete reads only the Workday board; the set keeps its collection time.
    reset();
    const done = await cli(["complete", ci, "--previous", second], { AUTOPILOT_NOW: "2026-11-15T20:00:00.000Z", ...env });
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /Reading the 1 sources/);
    assert.ok((requests()["workday"] ?? 0) > 0);
    for (const [system, n] of Object.entries(requests())) if (system !== "workday") assert.equal(n, 0, system);
    const completed = readSet(ci);
    assert.equal(completed.collectedAt, "2026-11-15T14:00:00.000Z");
    const workday = board(completed, "workday", WORKDAY);
    assert.equal(workday.error, null);
    assert.equal(workday.postings.length, read.postings.length);
    for (const p of workday.postings) assert.deepEqual([p.firstSeen, p.lastSeen], ["2026-11-15T08:00:00.000Z", "2026-11-15T20:00:00.000Z"]);
    assert.deepEqual(board(completed, "greenhouse", "acme"), board(skipped, "greenhouse", "acme"));
    assert.deepEqual(completed.discovered, skipped.discovered);
  });

  test("--skip names systems the collection knows", async (t) => {
    const dir = tempDir(t);
    const res = await cli(["collect", "--out", join(dir, "set.json.gz"), "--skip", "workday,nope"], { AUTOPILOT_NOW: NOW });
    assert.equal(res.code, 1);
    assert.match(res.stderr, /unknown system nope/);
  });

  test("a previous set that cannot be read starts the collection fresh", async (t) => {
    const dir = tempDir(t);
    const previous = join(dir, "previous.json.gz");
    writeFileSync(previous, "not gzip");
    const res = await cli(["collect", "--out", join(dir, "set.json.gz"), "--previous", previous], { AUTOPILOT_NOW: NOW });
    assert.equal(res.code, 0, res.stderr);
    assert.match(res.stderr, /Starting fresh/);
    assert.equal(board(readSet(join(dir, "set.json.gz")), "greenhouse", "acme").postings.length, 9);
  });

  test("fresh tells the launcher whether a set is at most 12 hours old", async (t) => {
    const dir = tempDir(t);
    const out = join(dir, "set.json.gz");
    await collect(out, NOW);
    const at = (hours: number): string => new Date(Date.parse(NOW) + hours * 3_600_000).toISOString();
    const fresh = await cli(["fresh", out], { AUTOPILOT_NOW: at(11) });
    assert.equal(fresh.code, 0, fresh.stderr);
    assert.match(fresh.stdout, /is fresh/);
    const stale = await cli(["fresh", out], { AUTOPILOT_NOW: at(13) });
    assert.equal(stale.code, 1);
    assert.match(stale.stdout, /is stale/);
    const missing = await cli(["fresh", join(dir, "none.json.gz")], { AUTOPILOT_NOW: NOW });
    assert.equal(missing.code, 1);
    assert.match(missing.stdout, /is missing/);
  });
});

describe("leak check", () => {
  const PERSONAL = {
    name: "Test Candidate",
    email: "Test.Candidate@example.org",
    phone: "+49 151 23456789",
    street: "Musterweg 7",
    github: "testcandidate42",
  };

  /** A guard built from a profile naming PERSONAL, the way the user builds theirs. */
  async function guard(dir: string): Promise<string> {
    const profile = join(dir, "profile.yml");
    writeFileSync(
      profile,
      [
        "personal:",
        `  full_name: "${PERSONAL.name}"`,
        `  email: "${PERSONAL.email}"`,
        "  phone:",
        `    e164: "${PERSONAL.phone.replace(/ /g, "")}"`,
        "  links:",
        "    github:",
        `      handle: "${PERSONAL.github}"`,
        "application_details:",
        "  address:",
        `    street: "${PERSONAL.street}"`,
        "",
      ].join("\n"),
    );
    const out = join(dir, "guard.json");
    const res = await cli(["guard", "--profile", profile, "--out", out], { AUTOPILOT_GUARD_KEY: GUARD_KEY });
    assert.equal(res.code, 0, res.stderr);
    return out;
  }

  async function check(path: string, guardPath: string, key = GUARD_KEY): Promise<{ code: number; stderr: string }> {
    return cli(["check", path, "--guard", guardPath], { AUTOPILOT_GUARD_KEY: key });
  }

  test("the guard holds hashes only, never the personal terms", async (t) => {
    const dir = tempDir(t);
    const text = readFileSync(await guard(dir), "utf8").toLowerCase();
    const parsed = JSON.parse(text) as { hmacsha256: string[] };
    assert.equal(parsed.hmacsha256.length, 5);
    for (const term of ["test candidate", "candidate", "example.org", "23456789", "musterweg", "testcandidate42"]) {
      assert.ok(!text.includes(term), `the guard names ${term}`);
    }
  });

  test("passes a collected set", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    await collect(path, NOW, { AUTOPILOT_SEARCH: searchWithLinks(dir) });
    const res = await check(path, await guard(dir));
    assert.equal(res.code, 0, res.stderr);
  });

  for (const [what, plant, expected] of [
    ["the email address", (p: CollectedPosting) => (p.description += ` Contact ${PERSONAL.email.toLowerCase()}.`), /names the user's email address/],
    ["the phone number in national form", (p: CollectedPosting) => (p.description += " Call 0151 2345 6789."), /names the user's phone number/],
    ["the full name", (p: CollectedPosting) => (p.title = `Referral from ${PERSONAL.name.toUpperCase()}`), /names a personal term/],
    ["the street", (p: CollectedPosting) => (p.description += ` Office: ${PERSONAL.street}, Hof.`), /names a personal term/],
    ["a profile handle", (p: CollectedPosting) => (p.applyUrl = `https://github.com/${PERSONAL.github}`), /names a personal term/],
    ["a GitHub token", (p: CollectedPosting) => (p.description += ` ghp_${"a1B2".repeat(9)}`), /looks like a GitHub token/],
    ["a private key", (p: CollectedPosting) => (p.description += " -----BEGIN RSA PRIVATE KEY-----"), /looks like a private key/],
    ["a field outside the schema", (p: CollectedPosting) => (p["score"] = 0.9), /not a collected set: .*score/],
  ] as const) {
    test(`fails the set when a posting holds ${what}`, async (t) => {
      const dir = tempDir(t);
      const path = join(dir, "set.json.gz");
      const set = await collect(path, NOW);
      const posting = set.boards[0]?.postings[0];
      assert.ok(posting);
      plant(posting);
      writeSet(path, set);
      const res = await check(path, await guard(dir));
      assert.equal(res.code, 1);
      assert.match(res.stderr, expected);
      assert.match(res.stderr, /must not be uploaded/);
    });
  }

  test("finds nothing with another key, and fails without a key", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    const set = await collect(path, NOW);
    const posting = set.boards[0]?.postings[0];
    assert.ok(posting);
    posting.description += ` Contact ${PERSONAL.email}.`;
    writeSet(path, set);
    const guardPath = await guard(dir);

    // The hashes are useless without the key they were made with.
    assert.equal((await check(path, guardPath, "another-key-0123456789abcdef0123456789")).code, 0);
    const keyless = await check(path, guardPath, "");
    assert.equal(keyless.code, 1);
    assert.match(keyless.stderr, /AUTOPILOT_GUARD_KEY must be set/);
    const short = await check(path, guardPath, "short");
    assert.equal(short.code, 1);
  });

  test("fails without a guard", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    await collect(path, NOW);
    const res = await check(path, join(dir, "missing.json"));
    assert.equal(res.code, 1);
    assert.match(res.stderr, /No guard at/);
  });
});

describe("nightly merge in run_discovery", () => {
  async function discoverDefault(collected: string): Promise<{ collection: Collection; boards: BoardView[] }> {
    await kit.startServer({ AUTOPILOT_COLLECTED: collected });
    await kit.startInDiscovery();
    const data = await kit.ok("run_discovery");
    return { collection: data["collection"] as Collection, boards: data["boards"] as (BoardView & { origin: string })[] };
  }

  test("a fresh set is used: its boards are not read again and keep the collection's times", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    // Six hours before the run.
    await collect(path, "2026-11-15T14:00:00.000Z");
    kit.fixtures.reset();

    const { collection, boards } = await discoverDefault(path);
    assert.deepEqual(collection, { status: "fresh", collectedAt: "2026-11-15T14:00:00.000Z", detail: null });
    const [acme] = boards as (BoardView & { origin: string })[];
    assert.deepEqual([acme?.origin, acme?.found, acme?.added], ["collected", 9, 9]);
    assert.deepEqual(kit.fixtures.requests, []);

    const job = await kit.job("7001001");
    assert.deepEqual([job.firstSeen, job.lastSeen], ["2026-11-15T14:00:00.000Z", "2026-11-15T14:00:00.000Z"]);
    // Filtered and scored as if read now.
    assert.equal((await kit.job("7001003")).state, "filtered");
    assert.ok(job.score !== null);
  });

  test("a set more than 12 hours old is not used; every board is read now", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    await collect(path, "2026-11-15T07:59:00.000Z");
    kit.fixtures.reset();

    const { collection, boards } = await discoverDefault(path);
    assert.equal(collection.status, "stale");
    assert.equal(collection.collectedAt, "2026-11-15T07:59:00.000Z");
    assert.match(collection.detail ?? "", /12\.0 hours ago, more than 12/);
    assert.equal((boards[0] as BoardView & { origin: string }).origin, "local");
    assert.ok(kit.fixtures.requests.length > 0);
    const job = await kit.job("7001001");
    assert.equal(job.firstSeen, NOW);
  });

  test("a missing or invalid set falls back to reading every board now", async (t) => {
    const dir = tempDir(t);
    const missing = await discoverDefault(join(dir, "none.json.gz"));
    assert.equal(missing.collection.status, "missing");
    assert.equal((missing.boards[0] as BoardView & { origin: string }).origin, "local");
    await kit.afterEach();

    const invalid = join(dir, "invalid.json.gz");
    writeSet(invalid, { version: 1, boards: "nope" });
    const res = await discoverDefault(invalid);
    assert.equal(res.collection.status, "invalid");
    assert.match(res.collection.detail ?? "", /is not a collected set/);
    assert.equal((res.boards[0] as BoardView & { origin: string }).origin, "local");
  });

  test("a board the collection failed to read is read now", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    kit.fixtures.script("acme", { status: 500 });
    const set = await collect(path, "2026-11-15T14:00:00.000Z");
    assert.notEqual(board(set, "greenhouse", "acme").error, null);
    kit.fixtures.reset();

    const { collection, boards } = await discoverDefault(path);
    assert.equal(collection.status, "fresh");
    const [acme] = boards as (BoardView & { origin: string })[];
    assert.deepEqual([acme?.origin, acme?.found, acme?.error], ["local", 9, null]);
    assert.ok(kit.fixtures.requests.length > 0);
  });

  test("the next night merges its newer set: first seen kept, changes and removals found", async (t) => {
    const dir = tempDir(t);
    const search = join(dir, "search.yml");
    writeFileSync(search, readFileSync(SEARCH, "utf8").replace("{ system: greenhouse, board: acme }", "{ system: greenhouse, board: churn }"));
    const env = { AUTOPILOT_SEARCH: search };
    const path = join(dir, "set.json.gz");
    const NIGHT_1 = "2026-11-15T14:00:00.000Z";
    const NIGHT_2 = "2026-11-16T14:00:00.000Z";

    await collect(path, NIGHT_1, env);
    await kit.startServer({ AUTOPILOT_COLLECTED: path, ...env });
    await kit.startInDiscovery();
    await kit.ok("run_discovery");
    await kit.finishRun();

    kit.fixtures.serve("churn", "churn.v2");
    await collect(path, NIGHT_2, env, path);
    kit.fixtures.requests.length = 0;
    await kit.restartAt("2026-11-16T20:00:00.000Z");
    await kit.startInDiscovery();
    const data = await kit.ok("run_discovery");
    assert.equal((data["collection"] as Collection).status, "fresh");
    const [churn] = data["boards"] as (BoardView & { origin: string })[];
    assert.deepEqual([churn?.origin, churn?.removed], ["collected", [expectedId("9503")]]);
    assert.deepEqual(kit.fixtures.requests, []);

    const all = await kit.jobs();
    const seen = (id: string): unknown => {
      const j = all.get(expectedId(id));
      return j && [j.change, j.firstSeen, j.lastSeen];
    };
    assert.deepEqual(seen("9501"), ["changed", NIGHT_1, NIGHT_2]);
    assert.deepEqual(seen("9505"), ["unchanged", NIGHT_1, NIGHT_2]);
    assert.deepEqual(seen("9504"), ["new", NIGHT_2, NIGHT_2]);
  });

  test("given sources are read now and the set is not used", async (t) => {
    const dir = tempDir(t);
    const path = join(dir, "set.json.gz");
    await collect(path, "2026-11-15T14:00:00.000Z");
    await kit.startServer({ AUTOPILOT_COLLECTED: path });
    await kit.startInDiscovery();
    const data = await kit.ok("run_discovery", { sources: [{ system: "greenhouse", board: "acme" }] });
    assert.deepEqual(data["collection"], { status: "not-used", collectedAt: null, detail: "sources were given" });
    assert.equal((data["boards"] as (BoardView & { origin: string })[])[0]?.origin, "local");
  });
});
