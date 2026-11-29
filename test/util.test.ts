// The shared helpers in src/util.

import assert from "node:assert/strict";
import { test } from "node:test";

import { errorMessage } from "../src/util/error.ts";
import { sha256Hex } from "../src/util/hash.ts";
import { escapeHtml } from "../src/util/html.ts";
import { isRecord } from "../src/util/record.ts";

test("errorMessage reads an Error's message and stringifies anything else", () => {
  assert.equal(errorMessage(new Error("boom")), "boom");
  assert.equal(errorMessage("plain"), "plain");
  assert.equal(errorMessage(42), "42");
});

test("isRecord accepts only plain objects", () => {
  assert.equal(isRecord({ a: 1 }), true);
  for (const v of [null, undefined, [], "x", 1]) assert.equal(isRecord(v), false);
});

test("escapeHtml escapes markup and both quote kinds, ampersand first", () => {
  assert.equal(escapeHtml(`<a href="x" t='y'>&amp;</a>`), "&lt;a href=&quot;x&quot; t=&#39;y&#39;&gt;&amp;amp;&lt;/a&gt;");
});

test("sha256Hex hashes text and bytes alike", () => {
  const abc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
  assert.equal(sha256Hex("abc"), abc);
  assert.equal(sha256Hex(new TextEncoder().encode("abc")), abc);
});
