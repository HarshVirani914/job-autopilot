// The ledger: importing the tracker and the earlier runs with a count check,
// matching one role across spellings, and applications the user adds by hand, given as
// commands.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { openCore, type Core } from "../src/core/core.ts";
import { startCore } from "./core-kit.ts";

const NOW = "2026-11-15T20:00:00.000Z";

const TRACKER = `
- company: Acme GmbH
  role: Machine Learning Intern
  status: Applied
  source_url: https://example.test/acme/1
  date_status_changed: "2026-11-01"
- company: Beta AG
  role: Data Student
  status: Rejected
  date_status_changed: "2026-11-02"
`;

// The columns of the removed run store that the import reads, as a user's state database has them.
const OLD_TABLES = `
CREATE TABLE runs (id TEXT PRIMARY KEY, dry_run INTEGER NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL, started_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE jobs (run_id TEXT NOT NULL, job_id TEXT NOT NULL, state TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (run_id, job_id));
CREATE TABLE postings (id TEXT PRIMARY KEY, source TEXT NOT NULL, source_id TEXT NOT NULL, company TEXT NOT NULL, title TEXT NOT NULL, location TEXT NOT NULL,
  description TEXT NOT NULL, apply_url TEXT NOT NULL, content_hash TEXT NOT NULL, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL);
CREATE TABLE applications (run_id TEXT NOT NULL, job_id TEXT NOT NULL, agent TEXT NOT NULL, system TEXT NOT NULL, apply_url TEXT NOT NULL, claimed_at TEXT NOT NULL,
  submit_clicked_at TEXT, PRIMARY KEY (run_id, job_id));
`;

/** Writes what earlier runs left into the old run store's tables, which nothing writes any more. */
function seedHistory(stateDb: string): void {
  const db = new DatabaseSync(stateDb);
  db.exec(OLD_TABLES);
  const run = (id: string, dry: number) =>
    db.prepare("INSERT INTO runs (id, dry_run, phase, status, started_at, updated_at) VALUES (?, ?, 'reporting', 'finished', ?, ?)").run(id, dry, NOW, NOW);
  const job = (runId: string, id: string, company: string | null, title: string, state: string, clicked = false) => {
    if (company !== null) {
      db.prepare(
        "INSERT INTO postings (id, source, source_id, company, title, location, description, apply_url, content_hash, first_seen, last_seen) VALUES (?, 'greenhouse', ?, ?, ?, 'Berlin', 'x', ?, ?, ?, ?)",
      ).run(id, id, company, title, `https://example.test/${id}`, id, NOW, NOW);
    }
    db.prepare("INSERT INTO jobs (run_id, job_id, state, updated_at) VALUES (?, ?, ?, ?)").run(runId, id, state, NOW);
    if (clicked) {
      db.prepare("INSERT INTO applications (run_id, job_id, agent, system, apply_url, claimed_at, submit_clicked_at) VALUES (?, ?, 'a', 'greenhouse', ?, ?, ?)").run(
        runId,
        id,
        `https://example.test/${id}`,
        NOW,
        NOW,
      );
    }
  };
  run("run-live", 0);
  run("run-dry", 1);
  job("run-live", "acme-other-board", "Acme Services", "Machine Learning Intern (m/w/d)", "submitted");
  job("run-live", "gamma", "Gamma SE", "AI Engineer", "needs-you");
  job("run-live", "failed", "Epsilon", "Platform Engineer", "failed");
  job("run-dry", "dry", "Zeta", "Research Intern", "needs-you");
  job("run-dry", "clicked", "Delta", "Backend Student", "failed", true);
  db.close();
}

function folders(t: TestContext): { data: string; stateDb: string } {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-ledger-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const data = join(dir, "data");
  mkdirSync(join(data, "applications"), { recursive: true });
  writeFileSync(join(data, "applications", "tracker.yml"), TRACKER);
  return { data, stateDb: join(dir, "state.db") };
}

function open(t: TestContext, at: { data: string; stateDb: string }): Core {
  const core = openCore(at.data, () => new Date(NOW), { stateDb: at.stateDb });
  t.after(() => core.close());
  return core;
}

const give = (core: Core, name: string, input: Record<string, unknown> = {}): Promise<Record<string, any>> => core.give(name, input, "cli");

const roles = async (core: Core) => (await give(core, "list_ledger"))["jobs"].map((j: any) => [j.company, j.role, j.status, j.origins.map((o: any) => o.source)]);

const history = async (core: Core, jobId: string) => (await give(core, "list_ledger", { job_id: jobId }))["events"].map((e: any) => [e.kind, e.who, e.reason, e.change.from, e.change.to]);

test("the import takes in the tracker and the earlier runs, one entry per role, and reports the counts", async (t) => {
  const at = folders(t);
  seedHistory(at.stateDb);
  const core = open(t, at);

  const report = await give(core, "import_ledger", { reason: "moving over" });
  assert.deepEqual(report["sources"], [
    { source: "tracker", found: true, read: 2, stored: 2, unstored: [], replaced: true },
    { source: "run_history", found: true, read: 3, stored: 3, unstored: [], replaced: true },
  ]);
  assert.deepEqual(await roles(core), [
    ["Acme GmbH", "Machine Learning Intern", "Applied", ["tracker", "run_history"]],
    ["Beta AG", "Data Student", "Rejected", ["tracker"]],
    ["Delta", "Backend Student", "NeedsYou", ["run_history"]],
    ["Gamma SE", "AI Engineer", "NeedsYou", ["run_history"]],
  ]);
  assert.deepEqual(await history(core, "job-1"), [
    ["job_added", "cli", "moving over", null, "Applied"],
    ["job_matched", "cli", "moving over", null, "run_history run-live/acme-other-board"],
  ]);
});

test("rows sharing a source value that is no web address stay separate roles", async (t) => {
  const at = folders(t);
  writeFileSync(
    join(at.data, "applications", "tracker.yml"),
    '- { company: Acme, role: AI Intern, source_url: "true" }\n- { company: Beta, role: Data Student, source_url: "true" }\n',
  );
  const core = open(t, at);
  await give(core, "import_ledger");
  assert.deepEqual((await give(core, "list_ledger"))["jobs"].map((j: any) => j.company), ["Acme", "Beta"]);
});

test("running the import twice changes nothing", async (t) => {
  const at = folders(t);
  seedHistory(at.stateDb);
  const core = open(t, at);
  const first = await give(core, "import_ledger");
  const snapshot = async () => [await give(core, "list_ledger"), ...(await Promise.all(["job-1", "job-2", "job-3", "job-4"].map((id) => history(core, id))))];
  const before = await snapshot();

  assert.deepEqual(await give(core, "import_ledger"), first);
  assert.deepEqual(await snapshot(), before);
});

test("a store whose counts differ is not marked replaced, until every row is stored", async (t) => {
  const at = folders(t);
  seedHistory(at.stateDb);
  const db = new DatabaseSync(at.stateDb);
  db.prepare("DELETE FROM postings WHERE id = 'gamma'").run();
  const core = open(t, at);

  const [tracker, runs] = (await give(core, "import_ledger"))["sources"];
  assert.equal(tracker.replaced, true);
  assert.deepEqual([runs.read, runs.stored, runs.replaced], [3, 2, false]);
  assert.deepEqual(runs.unstored, [{ ref: "run-live/gamma", why: "its posting is no longer kept" }]);
  assert.deepEqual(
    (await give(core, "list_ledger"))["imports"].map((i: any) => [i.source, i.replaced]),
    [["run_history", false], ["tracker", true]],
  );

  db.prepare(
    "INSERT INTO postings (id, source, source_id, company, title, location, description, apply_url, content_hash, first_seen, last_seen) VALUES ('gamma', 'greenhouse', 'gamma', 'Gamma SE', 'AI Engineer', 'Berlin', 'x', '', 'gamma', ?, ?)",
  ).run(NOW, NOW);
  db.close();
  assert.equal((await give(core, "import_ledger"))["sources"][1].replaced, true);
});

test("without a run history file nothing is marked replaced for it", async (t) => {
  const core = open(t, folders(t));
  assert.deepEqual((await give(core, "import_ledger"))["sources"][1], { source: "run_history", found: false, read: 0, stored: 0, unstored: [], replaced: false });
});

test("a status the tracker changed since the last import reaches the ledger as an event", async (t) => {
  const at = folders(t);
  const core = open(t, at);
  await give(core, "import_ledger");
  const db = new DatabaseSync(join(at.data, "otium.db"));
  db.prepare("UPDATE applications SET status = 'Interviewing', date_status_changed = '2026-11-10' WHERE company = 'Acme GmbH'").run();
  db.close();

  await give(core, "import_ledger", { reason: "they replied" });
  assert.equal((await give(core, "list_ledger"))["jobs"][0].status, "Interviewing");
  assert.deepEqual((await history(core, "job-1")).at(-1), ["job_status_changed", "cli", "they replied", "Applied", "Interviewing"]);
});

test("an application added by hand is in the ledger once, and importing afterwards adds no duplicate", async (t) => {
  const core = open(t, folders(t));
  const added = (await give(core, "add_application", { company: "Omega GmbH", role: "Working Student AI", reason: "applied on their site" }))["job"];
  assert.deepEqual([added.id, added.status], ["job-1", "Applied"]);
  assert.deepEqual(await history(core, "job-1"), [["job_added", "cli", "applied on their site", null, "Applied"]]);
  await assert.rejects(() => give(core, "add_application", { company: "Omega", role: "Werkstudent AI (m/w/d)" }), {
    message: "The ledger already has this role as job-1: Working Student AI at Omega GmbH (Applied).",
  });

  await give(core, "import_ledger");
  assert.deepEqual((await roles(core)).filter((r: any) => String(r[0]).startsWith("Omega")), [["Omega GmbH", "Working Student AI", "Applied", ["manual", "tracker"]]]);
});

test("the import reads the run history the surfaces are set up with", async (t) => {
  const { cli, pipeline } = await startCore(t);
  seedHistory(pipeline.dbPath);
  const answer = await cli.give("import_ledger");
  assert.equal(answer.refused, null);
  assert.deepEqual([answer.data["sources"][1].found, answer.data["sources"][1].read], [true, 3]);
});
