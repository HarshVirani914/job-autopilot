// The reference lists every setting: a setting added to the definitions without a line in
// docs/reference.md fails here, so the documentation cannot fall behind the code.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { DEFINITIONS, TOPICS } from "../src/settings/definitions.ts";
import { SECRETS } from "../src/secrets/secrets.ts";

const reference = readFileSync(join(import.meta.dirname, "..", "docs", "reference.md"), "utf8");

test("docs/reference.md lists every setting by its key, under its topic, and every secret by its id", () => {
  const missing = DEFINITIONS.filter((d) => !reference.includes(`| \`${d.key}\` |`)).map((d) => d.key);
  assert.deepEqual(missing, []);
  for (const topic of TOPICS) assert.ok(reference.includes(`### ${topic}\n`), `topic ${topic}`);
  assert.deepEqual(SECRETS.filter((s) => !reference.includes(`| \`${s.id}\` |`)).map((s) => s.id), []);
});

test("every setting has a label and a unique key", () => {
  assert.equal(new Set(DEFINITIONS.map((d) => d.key)).size, DEFINITIONS.length);
  for (const d of DEFINITIONS) assert.ok(d.label.length > 0, d.key);
});
