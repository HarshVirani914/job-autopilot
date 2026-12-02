// The new core stands beside the current pipeline: nothing it imports, directly or through
// another file, is the current run store, phases or tools.

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";

const SRC = new URL("../src", import.meta.url).pathname;

test("the core imports neither the current run store, nor its phases, nor its tools", () => {
  const queue = readdirSync(join(SRC, "core"), { recursive: true, encoding: "utf8" }).map((f) => join(SRC, "core", f));
  assert.ok(queue.length > 0);
  const seen = new Set<string>();
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    if (seen.has(file) || !file.endsWith(".ts")) continue;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:from|import\()\s*"(\.[^"]+)"/g)) queue.push(resolve(dirname(file), m[1] as string));
  }
  const forbidden = [...seen].map((f) => relative(SRC, f)).filter((f) => /^pipeline\/(store|states|flow|server|tools)\b|(^|\/)tools(\.ts$|\/)/.test(f));
  assert.deepEqual(forbidden, []);
});
