// The tracker command (src/cv/main.ts tracker), driven as the user runs it, against a
// scratch user data directory. Ported from the Resumes repository's cv/test/tracker.test.mjs.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { parse } from "yaml";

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

type Row = { company: string; role: string; folder: string; status: string; notes: string; archived: boolean; date_added: string };
const rows = (dir: string): Row[] => parse(readFileSync(join(dir, "applications", "tracker.yml"), "utf8")) as Row[];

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

test("dates are written quoted, so YAML 1.1 readers keep them as text", (t) => {
  const dir = dataDir(t);
  addAcme(dir);
  assert.match(readFileSync(join(dir, "applications", "tracker.yml"), "utf8"), /date_added: "\d{4}-\d{2}-\d{2}"/);
});

test("archive moves the folder to applications/_archive and keeps the row; TRACKER.md lists it as archived", (t) => {
  const dir = dataDir(t);
  addAcme(dir, "Rejected");
  assert.equal(run(dir, "archive", "Acme_AI").code, 0);
  const [row] = rows(dir);
  assert.equal(row?.archived, true);
  assert.equal(row?.folder, join("applications", "_archive", "Acme_AI"));
  assert.ok(existsSync(join(dir, "applications", "_archive", "Acme_AI", "cv.content.yml")));
  assert.ok(!existsSync(join(dir, "applications", "Acme_AI")));
  assert.match(readFileSync(join(dir, "applications", "TRACKER.md"), "utf8"), /## Archived \(1\)/);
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
