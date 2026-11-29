// The tracker command (src/cv/main.ts tracker), driven as the user runs it, against a
// scratch user data directory, and the tracker module behind it. Ported from the Resumes
// repository's cv/test/tracker.test.mjs; the storage is otium.db since #130.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { Tracker, type TrackerEntry } from "../src/tracker/tracker.ts";

const MAIN = new URL("../src/cv/main.ts", import.meta.url).pathname;

function dataDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-tracker-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "applications", "Acme_AI"), { recursive: true });
  writeFileSync(join(dir, "applications", "Acme_AI", "cv.content.yml"), "x");
  return dir;
}

function run(dir: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [MAIN, "tracker", ...args], { env: { ...process.env, AUTOPILOT_DATA: dir }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const rows = (dir: string): TrackerEntry[] => Tracker.use(dir, (t) => t.list({ all: true }));

const addAcme = (dir: string, status = "Drafting") =>
  run(dir, "add", "--company", "Acme", "--role", "AI Intern", "--folder", "applications/Acme_AI", "--status", status);

test("add inserts once, set and note find the row by folder or name, and a bad status is refused", (t) => {
  const dir = dataDir(t);
  assert.equal(addAcme(dir).code, 0);
  assert.equal(run(dir, "add", "--company", "acme", "--role", "ai intern").code, 0, "the same company and role update the row");
  assert.equal(rows(dir).length, 1);
  assert.equal(run(dir, "set", "Acme_AI", "Applied").code, 0);
  assert.equal(run(dir, "note", "acme", "phone screen").code, 0);
  const [row] = rows(dir);
  assert.deepEqual([row?.status, row?.notes], ["Applied", "phone screen"]);

  const bad = run(dir, "set", "Acme_AI", "Ghosted");
  assert.equal(bad.code, 1);
  assert.match(bad.err, /✗ invalid status "Ghosted"/);
  assert.match(run(dir, "set", "nothing", "Applied").err, /no application matches "nothing"/);
});

test("list shows the active rows, and archived ones only with --all", (t) => {
  const dir = dataDir(t);
  addAcme(dir, "Rejected");
  run(dir, "add", "--company", "Beta", "--role", "Dev");
  run(dir, "archive", "Acme_AI");
  assert.doesNotMatch(run(dir, "list").out, /Acme/);
  assert.match(run(dir, "list", "--all").out, /Acme — AI Intern {2}\[archived\]/);
  assert.match(run(dir, "list").out, /Beta — Dev/);
});

test("the dates are today, and the status date moves only when the status does", (t) => {
  const dir = dataDir(t);
  addAcme(dir);
  const today = new Date().toISOString().slice(0, 10);
  assert.deepEqual([rows(dir)[0]?.date_added, rows(dir)[0]?.date_status_changed], [today, today]);
});

test("archive moves the folder to applications/_archive and keeps the row", (t) => {
  const dir = dataDir(t);
  addAcme(dir, "Rejected");
  assert.equal(run(dir, "archive", "Acme_AI").code, 0);
  const [row] = rows(dir);
  assert.equal(row?.archived, true);
  assert.equal(row?.folder, join("applications", "_archive", "Acme_AI"));
  assert.ok(existsSync(join(dir, "applications", "_archive", "Acme_AI", "cv.content.yml")));
  assert.ok(!existsSync(join(dir, "applications", "Acme_AI")));
  assert.ok(!existsSync(join(dir, "applications", "TRACKER.md")), "there is no generated TRACKER.md any more");
});

test("clean is a dry run until --yes, and --delete removes rows and folders only inside applications/", (t) => {
  const dir = dataDir(t);
  addAcme(dir, "Rejected");
  run(dir, "add", "--company", "Escape", "--role", "R", "--folder", "../outside", "--status", "Rejected");

  const dry = run(dir, "clean", "--delete");
  assert.match(dry.out, /Dry run/);
  assert.equal(rows(dir).length, 2);

  assert.equal(run(dir, "clean", "--delete", "--yes").code, 0);
  assert.deepEqual(rows(dir), []);
  assert.ok(!existsSync(join(dir, "applications", "Acme_AI")));
});

test("processes writing at the same time lose no update", async (t) => {
  const dir = dataDir(t);
  run(dir, "list"); // creates otium.db once, so the writers race on rows, not on creation
  const writers = Array.from({ length: 12 }, (_, i) =>
    new Promise<number | null>((done) => {
      const child = spawn(process.execPath, [MAIN, "tracker", "add", "--company", `Company${i}`, "--role", "Engineer"], {
        env: { ...process.env, AUTOPILOT_DATA: dir },
        stdio: "ignore",
      });
      child.on("close", done);
    }),
  );
  assert.deepEqual(await Promise.all(writers), Array(12).fill(0));
  assert.equal(rows(dir).length, 12, "every row was kept");
});

test("a tracker.yml from before otium.db is imported once, then kept as tracker.yml.imported", (t) => {
  const dir = dataDir(t);
  const yml = join(dir, "applications", "tracker.yml");
  writeFileSync(
    yml,
    [
      "- company: Old Corp",
      "  role: Data Engineer",
      "  folder: applications/Old_DE",
      "  status: Applied",
      "  date_added: '2026-01-05'",
      "  date_status_changed: '2026-01-09'",
      "  archived: true",
      "  notes: from the yml",
      "",
    ].join("\n"),
  );
  assert.deepEqual(rows(dir).map((r) => [r.company, r.role, r.status, r.date_added, r.date_status_changed, r.archived, r.channel, r.notes]), [
    ["Old Corp", "Data Engineer", "Applied", "2026-01-05", "2026-01-09", true, "manual", "from the yml"],
  ]);
  assert.ok(!existsSync(yml), "the old file is not read again");
  assert.ok(existsSync(`${yml}.imported`), "it is kept as a backup");

  writeFileSync(yml, "- company: Ignored\n  role: Row\n"); // a file that appears later is imported, too, without losing rows
  assert.deepEqual(rows(dir).map((r) => r.company).sort(), ["Ignored", "Old Corp"]);
  assert.ok(existsSync(`${yml}.imported-2`));
});

test("a tracker.yml that cannot be read stops the tracker and is left where it is", (t) => {
  const dir = dataDir(t);
  const yml = join(dir, "applications", "tracker.yml");
  writeFileSync(yml, "- company: [unclosed\n");
  const res = run(dir, "list");
  assert.equal(res.code, 1);
  assert.match(res.err, /Cannot read the tracker .*tracker\.yml/);
  assert.ok(existsSync(yml));
});
