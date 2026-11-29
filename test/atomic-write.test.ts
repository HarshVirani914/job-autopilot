// The atomic file write (src/files/atomic.ts) that the vault, the review settings, board
// sessions, run summaries and the Hermes profile share.

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { writeFileAtomic, writeJsonAtomic } from "../src/files/atomic.ts";

function folder(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "autopilot-atomic-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const mode = (path: string): number => statSync(path).mode & 0o777;

test("writes the file, makes missing folders and leaves no temporary file", (t) => {
  const dir = folder(t);
  const path = join(dir, "a", "b", "file.txt");
  writeFileAtomic(path, "hello");
  assert.equal(readFileSync(path, "utf8"), "hello");
  assert.deepEqual(readdirSync(join(dir, "a", "b")), ["file.txt"]);
});

test("replaces an existing file whole and keeps its permissions unless a mode is given", (t) => {
  const dir = folder(t);
  const path = join(dir, "file.txt");
  writeFileSync(path, "old");
  chmodSync(path, 0o640);
  writeFileAtomic(path, "new");
  assert.deepEqual([readFileSync(path, "utf8"), mode(path)], ["new", 0o640]);
  writeFileAtomic(path, "newer", { mode: 0o600 });
  assert.deepEqual([readFileSync(path, "utf8"), mode(path)], ["newer", 0o600]);
});

test("a private file is private from the start, whatever the umask", (t) => {
  const dir = folder(t);
  const path = join(dir, "vault.age");
  writeFileAtomic(path, new Uint8Array([1, 2, 3]), { mode: 0o600 });
  assert.equal(mode(path), 0o600);
  assert.deepEqual([...readFileSync(path)], [1, 2, 3]);
});

test("a check that throws keeps the old file and removes the temporary one", (t) => {
  const dir = folder(t);
  const path = join(dir, "config.yml");
  writeFileSync(path, "good");
  assert.throws(
    () => writeFileAtomic(path, "bad", { check: (temp) => { assert.equal(readFileSync(temp, "utf8"), "bad"); throw new Error("not valid"); } }),
    /not valid/,
  );
  assert.equal(readFileSync(path, "utf8"), "good");
  assert.deepEqual(readdirSync(dir), ["config.yml"]);
});

test("a failed write of a new file leaves nothing behind", (t) => {
  const dir = folder(t);
  const path = join(dir, "new.json");
  assert.throws(() => writeFileAtomic(path, "x", { check: () => { throw new Error("no"); } }), /no/);
  assert.ok(!existsSync(path));
  assert.deepEqual(readdirSync(dir), []);
});

test("writeJsonAtomic saves indented JSON with a final newline", (t) => {
  const dir = folder(t);
  const path = join(dir, "state.json");
  writeJsonAtomic(path, { a: 1 });
  assert.equal(readFileSync(path, "utf8"), '{\n  "a": 1\n}\n');
});
