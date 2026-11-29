// The no-command screen of `otium`: the mark beside the text on a wide terminal, text only
// when narrow or piped, and colour codes only when asked for.

import assert from "node:assert/strict";
import { test } from "node:test";

import { splash } from "../src/cli/splash.ts";

test("a wide terminal gets the mark beside the name, version and first commands", () => {
  const out = splash({ version: "1.2.3", columns: 120, color: false });
  const lines = out.split("\n");
  assert.match(out, /\bOtium\b/);
  assert.match(out, /v1\.2\.3/);
  assert.match(out, /otium init\s+guided setup/);
  assert.match(out, /otium help\s+view all commands/);
  assert.ok(lines.length > 15, "the mark adds rows");
  assert.ok(lines.some((l) => /^\s*[-+=*#%@:.]{6,}/.test(l) && /Otium|Finds|v1\.2\.3/.test(l)), "text sits on the same rows as the mark");
});

test("a narrow or piped output gets the text without the mark", () => {
  for (const columns of [undefined, 60]) {
    const out = splash({ version: "1.2.3", columns, color: false });
    assert.ok(out.split("\n").length < 16, "no extra rows for the mark");
    assert.doesNotMatch(out, /[#%@]{4}/);
  }
});

test("colour codes appear only when asked for", () => {
  assert.doesNotMatch(splash({ version: "1", columns: 120, color: false }), /\x1b/);
  assert.match(splash({ version: "1", columns: 120, color: true }), /\x1b\[/);
});
